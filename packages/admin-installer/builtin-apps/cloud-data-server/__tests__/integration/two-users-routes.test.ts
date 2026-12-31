/**
 * Two users through the broker's own routes, against one real Postgres.
 *
 * The plan's two-user route test: user A writes, and user B reads, lists,
 * counts, labels, signs, syncs and deletes through the same routes and gets
 * none of A's library. Every query here runs as SQL against PGlite, so this
 * checks the cut end to end: the gate names the user, the adapters compile
 * through the user-scoped compiler, and the tripwire refuses any statement
 * that went around it. The adapter-level version, over every adapter and
 * applier operation, is `storage-aurora-dsql/__tests__/two-users.test.ts`.
 *
 * Not every route has a case. The broker's router is a chain of conditions
 * rather than a table, so the routes cannot be enumerated from it; the cases
 * cover each kind of access — read by id, list, count, label, sign, sync,
 * delete — and the tripwire covers every statement any route issues.
 *
 * See `~/projects/starkeep/plan-multi-user-roles-2026-10-16.md`, phase 4
 * "Checks".
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../../src/handler-utils.js";
import { genuinePhone, type PhoneProof } from "../../src/genuine-phone.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import { SYNC_HEADERS } from "../sync-headers.js";
import {
  createAppNodeWatermarks,
  createCloudSchema,
} from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import { createHash, sign } from "node:crypto";
import { PutParameterCommand, ParameterAlreadyExists } from "@aws-sdk/client-ssm";
import {
  deserializeHLC,
  mobileSignedMessage,
  pgColumnType,
  serializeHLC,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import {
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE,
  FILE_RECORDS_TABLE_INFO,
} from "@starkeep/common-data-api";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import { resetMobileKeyCaches } from "../../src/mobile-keys.js";
import {
  TEST_CERT_DIGEST,
  TEST_PACKAGE,
  testAuthority,
  type KeyPair,
} from "../attestation-chain.js";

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

const DRIVE = "starkeep-drive";
const A = "user-a";
const B = "user-b";
const HASH = "c".repeat(64);

type HandlerModule = typeof import("../../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let takeOverlapRefusals: HandlerModule["__takeOverlapRefusalsForTests"];
let setRevoked: HandlerModule["__setRevokedSerialsForTests"];
/** Each user's token from the mobile-apps client, as Photos Mobile holds it. */
const mobileTokens: Record<string, string> = {};
const MOBILE_CLIENT_ID = "test-mobile-client";
const authority = testAuthority();
/** The proofs the handler trusts, in place of `phone-proofs.ts`: the test root's. */
const proofs = vi.hoisted((): PhoneProof[] => []);
vi.mock("../../src/phone-proofs.js", () => ({ PHONE_PROOFS: proofs }));
/** SSM parameters the broker wrote: the mobile keys. */
let ssmWrites: Map<string, string>;
const tokens: Record<string, string> = {};
/** Each user's token from the device client, as a signed-in desktop or phone holds it. */
const deviceTokens: Record<string, string> = {};
const DEVICE_CLIENT_ID = "test-device-client";
let pg: PGlite;

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "pglite.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = CF_SIGNING_PARAM;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const mod = await import("../../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  takeOverlapRefusals = mod.__takeOverlapRefusalsForTests;
  setRevoked = mod.__setRevokedSerialsForTests;
  proofs.splice(0, proofs.length, genuinePhone([authority.rootPem]));
  setRevoked(new Set());
  await installUserTokenFixture();
  tokens[A] = await mintTestUserToken({ sub: A });
  tokens[B] = await mintTestUserToken({ sub: B });
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = DEVICE_CLIENT_ID;
  process.env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID = MOBILE_CLIENT_ID;
  for (const user of [A, B]) {
    deviceTokens[user] = await mintTestUserToken({ sub: user, aud: DEVICE_CLIENT_ID });
    mobileTokens[user] = await mintTestUserToken({ sub: user, aud: MOBILE_CLIENT_ID });
  }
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
    INSERT INTO platform.app_label_keys (app_id, key, description) VALUES ('${DRIVE}', 'faces', null);
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage (
      user_id text NOT NULL,
      node_id text NOT NULL,
      hlc text NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
  `);
  await createAppNodeWatermarks(pg, "app_data.starkeep_drive__");
  setDbFactory({
    createClient: async () => ({
      async query(text, values) {
        const result = await pg.query(text, values as unknown[] | undefined);
        return { rows: result.rows as Record<string, unknown>[] };
      },
      async end() {},
    }),
  });

  ssmMock.reset();
  stsMock.reset();
  s3Mock.reset();
  resetMobileKeyCaches();
  ssmWrites = new Map();
  ssmMock.on(PutParameterCommand).callsFake(async (input: { Name: string; Value: string }) => {
    if (ssmWrites.has(input.Name)) {
      throw new ParameterAlreadyExists({ message: "exists", $metadata: {} });
    }
    ssmWrites.set(input.Name, input.Value);
    return {};
  });
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name?: string }) => {
    const written = ssmWrites.get(input.Name!);
    if (written !== undefined) return { Parameter: { Value: written } };
    if (input.Name === CF_SIGNING_PARAM) {
      return {
        Parameter: {
          Value: JSON.stringify({
            keyPairId: "KTEST",
            domain: "dtest.cloudfront.net",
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
  // A refused overlap on a path that logs and carries on fails nothing else.
  expect(takeOverlapRefusals()).toEqual([]);
});

function as(
  userId: string,
  method: string,
  subPath: string,
  body?: unknown,
  appId: string = DRIVE,
): APIGatewayEvent {
  const bodyless = method === "GET" || method === "HEAD" || method === "DELETE";
  const bodyStr = body === undefined ? undefined : JSON.stringify(body);
  const headers = signRequest({
    appId,
    hmacSecret: `secret-${appId}`,
    method,
    path: subPath,
    ...(bodyless ? {} : { body: bodyStr }),
  });
  return {
    rawPath: `/apps/${appId}${subPath}`,
    requestContext: { http: { method } },
    headers: { ...SYNC_HEADERS, ...headers, "X-Starkeep-User-Token": tokens[userId]! },
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
  };
}

/** The same call from a signed-in device: the device token alone, no app signature. */
async function callAsDevice(
  userId: string,
  method: string,
  subPath: string,
  body?: unknown,
  appId: string = DRIVE,
) {
  const bodyStr = body === undefined ? undefined : JSON.stringify(body);
  const res = await handler(
    {
      rawPath: `/apps/${appId}${subPath}`,
      requestContext: { http: { method } },
      headers: { ...SYNC_HEADERS, "X-Starkeep-User-Token": deviceTokens[userId]! },
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    },
    context,
  );
  return {
    status: res.statusCode,
    body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {},
  };
}

async function call(
  userId: string,
  method: string,
  subPath: string,
  body?: unknown,
  appId: string = DRIVE,
) {
  const res = await handler(as(userId, method, subPath, body, appId), context);
  return {
    status: res.statusCode,
    body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {},
  };
}

/** A's photo, registered by hash: the bytes are "already uploaded". */
async function aWritesAPhoto(): Promise<string> {
  const res = await call(A, "POST", "/data/records", {
    type: "image/jpeg",
    contentType: "image/jpeg",
    contentHash: HASH,
    sizeBytes: 3,
    fileName: "cat.jpg",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const record = res.body["record"] as { id: string; object_storage_key: string };
  expect(record.object_storage_key).toBe(`common-data/${A}/image/cc/${HASH}`);
  return record.id;
}

describe("two users through the broker", () => {
  it("B reads, lists and counts none of A's records", async () => {
    const id = await aWritesAPhoto();

    expect((await call(A, "GET", `/data/records/${id}`)).status).toBe(200);
    expect((await call(B, "GET", `/data/records/${id}`)).status).toBe(404);
    expect((await call(B, "GET", "/data/records")).body["records"]).toEqual([]);
    expect((await call(B, "GET", "/data/types")).body["total"]).toBe(0);
    expect((await call(A, "GET", "/data/types")).body["total"]).toBe(1);
  });

  it("B can neither label nor sign A's record", async () => {
    const id = await aWritesAPhoto();

    const label = await call(B, "POST", "/data/labels", {
      labels: [{ recordId: id, key: "faces", value: "Eve" }],
    });
    expect(label.status).not.toBe(200);
    const { rows } = await pg.query("SELECT * FROM common_data.record_labels");
    expect(rows).toEqual([]);

    const urls = await call(B, "POST", "/data/records/file-urls", { ids: [id] });
    expect(JSON.stringify(urls.body)).not.toContain(HASH);
  });

  it("B's sync exchange carries none of A's records", async () => {
    const id = await aWritesAPhoto();

    const forB = await call(B, "POST", "/sync/exchange", { watermarks: {} });
    expect(forB.status, JSON.stringify(forB.body)).toBe(200);
    expect(forB.body["records"]).toEqual([]);
    const forA = await call(A, "POST", "/sync/exchange", { watermarks: {} });
    expect((forA.body["records"] as Array<{ id: string }>).map((r) => r.id)).toEqual([id]);
  });

  it("B's signed-in device syncs none of A's records, and A's syncs A's", async () => {
    const id = await aWritesAPhoto();

    const forB = await callAsDevice(B, "POST", "/sync/exchange", { watermarks: {} });
    expect(forB.status, JSON.stringify(forB.body)).toBe(200);
    expect(forB.body["records"]).toEqual([]);
    const forA = await callAsDevice(A, "POST", "/sync/exchange", { watermarks: {} });
    expect((forA.body["records"] as Array<{ id: string }>).map((r) => r.id)).toEqual([id]);
  });

  it("B's signed-in device reads none of A's records through the read-only routes", async () => {
    await aWritesAPhoto();

    expect((await callAsDevice(B, "GET", "/data/records")).body["records"]).toEqual([]);
    expect((await callAsDevice(A, "GET", "/data/types")).body["total"]).toBe(1);
  });

  it("B's signed-in device can neither presign, stat nor HEAD A's file", async () => {
    await aWritesAPhoto();
    const aKey = `common-data/${A}/image/cc/${HASH}`;

    expect((await callAsDevice(B, "POST", "/files/presign", { key: aKey })).status).toBe(403);
    expect((await callAsDevice(B, "GET", `/files/${aKey}/presign`)).status).toBe(403);
    expect((await callAsDevice(B, "GET", `/files/${aKey}/stat`)).status).toBe(403);
    expect((await callAsDevice(B, "HEAD", `/files/${aKey}`)).status).toBe(403);

    // A's own device reaches the same file, so the refusals above are about
    // the user, not the route.
    expect((await callAsDevice(A, "GET", `/files/${aKey}/stat`)).status).toBe(200);
    expect((await callAsDevice(A, "HEAD", `/files/${aKey}`)).status).toBe(200);
  });

  it("B cannot delete A's record", async () => {
    const id = await aWritesAPhoto();

    expect((await call(B, "DELETE", `/data/records/${id}`)).status).toBe(404);
    // The get route answers 404 for a deleted record, so A's 200 is the proof.
    expect((await call(A, "GET", `/data/records/${id}`)).status).toBe(200);
  });

  it("tags each app session with the user it acts for, one session per user", async () => {
    // Users no earlier case has used, so the warm credential cache holds no
    // session for them.
    tokens["user-c"] = await mintTestUserToken({ sub: "user-c" });
    tokens["user-d"] = await mintTestUserToken({ sub: "user-d" });
    await call("user-c", "GET", "/data/records");
    await call("user-d", "GET", "/data/records");
    await call("user-c", "GET", "/data/records");
    const tags = stsMock
      .commandCalls(AssumeRoleCommand)
      .map((c) => c.args[0].input)
      .filter((input) => input.RoleArn!.endsWith(`-app-${DRIVE}-role`))
      .map((input) => input.Tags);
    // C's second request reuses C's session.
    expect(tags).toEqual([
      [{ Key: "starkeep:userId", Value: "user-c" }],
      [{ Key: "starkeep:userId", Value: "user-d" }],
    ]);
  });

  it("the same photo is one record per user, each under its own key", async () => {
    const id = await aWritesAPhoto();
    const res = await call(B, "POST", "/data/records", {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: HASH,
      sizeBytes: 3,
      fileName: "cat.jpg",
    });
    expect(res.status).toBe(201);
    const record = res.body["record"] as { id: string; object_storage_key: string };
    // Content-addressed: one file, one id, in each library.
    expect(record.id).toBe(id);
    expect(record.object_storage_key).toBe(`common-data/${B}/image/cc/${HASH}`);
    const { rows } = await pg.query("SELECT user_id FROM common_data.records ORDER BY user_id");
    expect(rows).toEqual([{ user_id: A }, { user_id: B }]);
  });
});

describe("a file of a type no app recognizes", () => {
  type SyncedRecord = Record<string, unknown> & {
    id: string;
    updatedAt: HLCTimestamp;
    deletedAt: HLCTimestamp | null;
    version: number;
  };

  async function aWritesAnUnknownFile(): Promise<string> {
    const res = await call(A, "POST", "/data/records", {
      type: "other/other",
      contentType: "application/octet-stream",
      contentHash: HASH,
      sizeBytes: 3,
      fileName: "notes.xyz",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body["record"] as { id: string }).id;
  }

  const ids = async (deleted: "exclude" | "only") => {
    const event = { ...as(A, "GET", "/data/records"), queryStringParameters: { deleted } };
    const res = await handler(event, context);
    expect(res.statusCode, res.body).toBe(200);
    return (JSON.parse(res.body!) as { records: Array<{ id: string }> }).records.map((r) => r.id);
  };

  /** What a computer that holds nothing yet pulls for this record. */
  async function pulled(id: string): Promise<SyncedRecord> {
    const res = await callAsDevice(A, "POST", "/sync/exchange", { watermarks: {} });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const record = (res.body["records"] as SyncedRecord[]).find((r) => r.id === id);
    expect(record).toBeDefined();
    return record!;
  }

  it("goes to the Trash and back in the cloud, and a computer pulls both changes", async () => {
    const id = await aWritesAnUnknownFile();

    const deleted = await call(A, "DELETE", `/data/records/${id}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await ids("exclude")).toEqual([]);
    expect(await ids("only")).toEqual([id]);
    expect((await pulled(id)).deletedAt).not.toBeNull();

    const restored = await call(A, "POST", `/data/records/${id}/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(await ids("exclude")).toEqual([id]);
    expect(await ids("only")).toEqual([]);
    expect((await pulled(id)).deletedAt).toBeNull();
  });

  it("leaves the cloud's library when a computer's delete syncs, and returns when its restore does", async () => {
    const id = await aWritesAnUnknownFile();
    const live = await pulled(id);
    const push = async (record: SyncedRecord) => {
      const res = await callAsDevice(A, "POST", "/sync/exchange", {
        watermarks: {},
        records: [record],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const at = (counter: number): HLCTimestamp => ({
      wallTime: live.updatedAt.wallTime + 1,
      counter,
      nodeId: "computer-a",
    });

    await push({ ...live, updatedAt: at(0), deletedAt: at(0), version: live.version + 1 });
    expect(await ids("exclude")).toEqual([]);
    expect(await ids("only")).toEqual([id]);

    const restored = { liveSince: at(1), updatedAt: at(1), version: live.version + 2 };
    await push({ ...live, ...restored, deletedAt: null });
    expect(await ids("exclude")).toEqual([id]);
    expect(await ids("only")).toEqual([]);
  });
});

describe("a mobile app through the broker", () => {
  const PHOTOS = "photos";

  /** Photos' mobile build registered with no cloud compute: grants, keys, identity. */
  async function registerPhotosMobile(): Promise<void> {
    await pg.exec(`
      INSERT INTO platform.access_grants (app_id, type_id, access) VALUES ('${PHOTOS}', 'image/jpeg', 'readwrite');
      INSERT INTO platform.app_label_keys (app_id, key, description) VALUES ('${PHOTOS}', 'album', null);
      INSERT INTO platform.app_mobile_identities (app_id, android_package, android_cert_digests, callback_scheme)
        VALUES ('${PHOTOS}', '${TEST_PACKAGE}', '${JSON.stringify([TEST_CERT_DIGEST])}', 'starkeep-photos');
    `);
  }

  /** Register a key for `userId`'s phone, and return a signer for it. */
  async function phoneOf(userId: string) {
    const token = mobileTokens[userId]!;
    const challenge = createHash("sha256").update(token).digest();
    const { chain, key } = authority.chain({ challenge });
    const res = await handler(
      {
        rawPath: `/apps/${DRIVE}/mobile/keys`,
        requestContext: { http: { method: "POST" } },
        headers: { "X-Starkeep-User-Token": token },
        body: JSON.stringify({ chain: chain.map((c) => c.toString("base64")) }),
      },
      context,
    );
    expect(res.statusCode, res.body).toBe(200);
    const keyId = (JSON.parse(res.body) as { keyId: string }).keyId;
    return {
      async call(method: string, subPath: string, body?: unknown, appId: string = DRIVE) {
        const bodyStr = body === undefined ? "" : JSON.stringify(body);
        const ts = Date.now();
        const message = mobileSignedMessage(appId, method, subPath, ts, Buffer.from(bodyStr));
        const out = await handler(
          {
            rawPath: `/apps/${appId}${subPath}`,
            requestContext: { http: { method } },
            headers: {
              ...SYNC_HEADERS,
              "X-Starkeep-User-Token": token,
              "X-Starkeep-Key-Id": keyId,
              "X-Starkeep-Key-Sig": sign("sha256", message, (key as KeyPair).privateKey).toString(
                "base64",
              ),
              "X-Starkeep-App-Ts": String(ts),
            },
            ...(body === undefined ? {} : { body: bodyStr }),
          },
          context,
        );
        return {
          status: out.statusCode,
          body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
        };
      },
    };
  }

  /** A's markdown note, registered by hash through Drive. */
  async function aWritesANote(): Promise<string> {
    const res = await call(A, "POST", "/data/records", {
      type: "document/markdown",
      contentType: "text/markdown",
      contentHash: "d".repeat(64),
      sizeBytes: 3,
      fileName: "note.md",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body["record"] as { id: string }).id;
  }

  it("syncs only the types the app's manifest grants, with no cloud compute for the app", async () => {
    await registerPhotosMobile();
    const photo = await aWritesAPhoto();
    await aWritesANote();

    const phone = await phoneOf(A);
    const pulled = await phone.call("POST", "/sync/exchange", { watermarks: {} });
    expect(pulled.status, JSON.stringify(pulled.body)).toBe(200);
    expect((pulled.body["records"] as Array<{ id: string }>).map((r) => r.id)).toEqual([photo]);

    // The desktop, on the same channel, still sees both.
    const desktop = await callAsDevice(A, "POST", "/sync/exchange", { watermarks: {} });
    expect((desktop.body["records"] as unknown[]).length).toBe(2);
  });

  it("refuses a label whose record type differs from its record's", async () => {
    await registerPhotosMobile();
    const photo = await aWritesAPhoto();
    const phone = await phoneOf(A);
    const pushLabel = (recordType: string) =>
      phone.call("POST", "/sync/exchange", {
        watermarks: {},
        labels: [
          {
            recordId: photo,
            appId: PHOTOS,
            key: "album",
            value: "x",
            recordType,
            createdAt: { wallTime: Date.now(), counter: 0, nodeId: "phone-a" },
            updatedAt: { wallTime: Date.now(), counter: 0, nodeId: "phone-a" },
            nodeId: "phone-a",
            deletedAt: null,
          },
        ],
      });

    // A phone's exchange narrows labels by their record type, so a forged one
    // would reach phones whose grants exclude the record.
    expect((await pushLabel("document/markdown")).status).toBe(403);
    expect((await pg.query("SELECT 1 FROM common_data.record_labels")).rows).toEqual([]);
    const ok = await pushLabel("image/jpeg");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it("[SYNC-732] answers a pushed entry with nothing that the app may not read", async () => {
    await registerPhotosMobile();
    const photo = await aWritesAPhoto();
    const note = await aWritesANote();
    const at = (wallTime: number, nodeId: string) => ({ wallTime, counter: 0, nodeId });
    const labelOf = (recordId: string, recordType: string, time: HLCTimestamp, more = {}) => ({
      recordId,
      appId: PHOTOS,
      key: "album",
      value: "x",
      recordType,
      createdAt: time,
      updatedAt: time,
      deletedAt: null,
      ...more,
    });
    // Another device's labels, which this phone's position says that it holds.
    const newer = at(Date.now(), "desk-a");
    const stored = await callAsDevice(A, "POST", "/sync/exchange", {
      watermarks: {},
      labels: [
        labelOf(photo, "image/jpeg", newer, { deletedAt: newer }),
        labelOf(note, "document/markdown", newer, { deletedAt: newer }),
      ],
    });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);

    const phone = await phoneOf(A);
    const older = at(1, "phone-a");
    const scan = (await phone.call("POST", "/sync/exchange", { watermarks: {} })).body;
    const records = scan["records"] as Array<{ updatedAt: HLCTimestamp }>;
    const watermarks = {
      "desk-a": newer,
      ...Object.fromEntries(
        records.map((r) => [r.updatedAt.nodeId, at(Date.now() + 60_000, r.updatedAt.nodeId)]),
      ),
    };
    const push = (body: Record<string, unknown>) =>
      phone.call("POST", "/sync/exchange", { watermarks, takesWinningVersions: true, ...body });

    // An older phone app does not ask for the versions that won, and gets none.
    const unasked = await push({
      labels: [labelOf(photo, "image/jpeg", older)],
      takesWinningVersions: undefined,
    });
    expect(unasked.body).toMatchObject({ records: [], labels: [], hasMore: false });
    expect((await push({ takesWinningVersions: "yes" })).status).toBe(400);

    // What the app may read comes back as a scan would return it.
    const own = await push({
      records: [{ ...records[0], updatedAt: older }],
      labels: [labelOf(photo, "image/jpeg", older)],
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body["records"]).toEqual(scan["records"]);
    expect(own.body["labels"]).toEqual(scan["labels"]);
    expect(own.body["labels"]).toMatchObject([{ recordId: photo, deletedAt: newer }]);

    for (const refused of [
      { labels: [labelOf(note, "document/markdown", older)] },
      { labels: [labelOf(note, "image/jpeg", older)] },
      { labels: [labelOf(photo, "image/jpeg", older, { appId: DRIVE })] },
      { records: [{ ...records[0], id: note, updatedAt: older }] },
    ]) {
      const answer = await push(refused);
      expect(answer.status).toBe(403);
      expect(Object.keys(answer.body)).toEqual(["error"]);
      expect(JSON.stringify(answer.body)).not.toMatch(/note\.md|desk-a/);
    }
  });

  it("answers a push on an app's channel with the app's rows alone", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables();
    const photo = await aWritesAPhoto();
    const exchange = (body: Record<string, unknown>) =>
      call(A, "POST", "/sync/exchange", { watermarks: {}, ...body }, PHOTOS);
    const older = captionRow("r1", "older", "desk-a");
    await new Promise((done) => setTimeout(done, 2));
    const newer = captionRow("r1", "newer", "phone-a");
    expect((await exchange({ appSyncableRows: [newer] })).status).toBe(200);
    const time = older.timestamp;
    const answer = await exchange({
      watermarks: { "phone-a": newer.timestamp },
      takesWinningVersions: true,
      appSyncableRows: [older],
      labels: [
        {
          recordId: photo,
          appId: PHOTOS,
          key: "album",
          value: "x",
          recordType: "image/jpeg",
          createdAt: time,
          updatedAt: time,
          deletedAt: null,
        },
      ],
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body["appSyncableRows"]).toMatchObject([{ row: { caption: "newer" } }]);
    expect(answer.body["records"]).toEqual([]);
    expect(answer.body["labels"]).toEqual([]);
  });

  it("reports a digest over exactly the rows the phone holds, so the two agree", async () => {
    await registerPhotosMobile();
    await aWritesAPhoto();
    await aWritesANote();
    const phone = await phoneOf(A);

    const res = await phone.call("POST", "/sync/exchange", {
      watermarks: {},
      requestDigest: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const records = res.body["records"] as Array<{ updatedAt: HLCTimestamp }>;
    expect(records).toHaveLength(1);
    // What the phone's own digest counts: the rows it received, per author
    // and time bucket, over the serialized timestamp.
    const width = res.body["digestPrefixLength"] as number;
    const expected = new Map<string, number>();
    for (const r of records) {
      const key = `${r.updatedAt.nodeId}|${serializeHLC(r.updatedAt).slice(0, width)}`;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
    const digest = res.body["digest"] as Array<{ nodeId: string; bucket: string; count: number }>;
    expect(new Map(digest.map((d) => [`${d.nodeId}|${d.bucket}`, d.count]))).toEqual(expected);
    // And the coverage watermark names the phone's rows alone.
    const watermarks = res.body["responderWatermarks"] as Record<string, HLCTimestamp>;
    expect(Object.values(watermarks).map(serializeHLC)).toEqual(
      records.map((r) => serializeHLC(r.updatedAt)),
    );
  });

  it("refuses a push carrying one record of a type the app may not write, whole", async () => {
    await registerPhotosMobile();
    const phone = await phoneOf(A);
    const res = await phone.call("POST", "/sync/exchange", {
      watermarks: {},
      records: [
        {
          id: "r-note",
          type: "document/markdown",
          createdAt: "2026-10-27T00:00:00.000Z",
          updatedAt: { wallTime: Date.now(), counter: 0, nodeId: "phone-1" },
          deletedAt: null,
          version: 1,
          contentHash: "d".repeat(64),
          objectStorageKey: `common-data/${A}/document/dd/${"d".repeat(64)}`,
          sizeBytes: 3,
          originAppId: PHOTOS,
        },
      ],
    });
    expect(res.status).toBe(403);
    const { rows } = await pg.query("SELECT id FROM common_data.records");
    expect(rows).toEqual([]);
  });

  it("presigns its own categories and refuses every other", async () => {
    await registerPhotosMobile();
    const phone = await phoneOf(A);
    const imageKey = `common-data/${A}/image/cc/${HASH}`;
    const noteKey = `common-data/${A}/document/dd/${"d".repeat(64)}`;
    expect((await phone.call("GET", `/files/${imageKey}/stat`)).status).not.toBe(403);
    expect((await phone.call("GET", `/files/${noteKey}/stat`)).status).toBe(403);
    expect((await phone.call("POST", "/files/presign", { key: noteKey })).status).toBe(403);
  });

  /**
   * Photos' own tables and its namespace row, as the install DDL leaves
   * them. Photos' manifest declares `files: true`, so its real namespace also
   * has the reserved file table; `filesEnabled: false` is the narrower shape.
   */
  async function createPhotosPrivateTables({ filesEnabled = false } = {}): Promise<void> {
    const columns = [
      { name: "record_id", type: "text", notNull: true, primaryKey: true },
      { name: "caption", type: "text", notNull: false, primaryKey: false },
      { name: "title", type: "text", notNull: false, primaryKey: false },
      { name: "date_taken_override", type: "text", notNull: false, primaryKey: false },
    ];
    // The install DDL appends the reserved table to the namespace's tables.
    const tables = [
      { name: "image_enriched", pkColumns: ["record_id"], columns },
      ...(filesEnabled ? [FILE_RECORDS_TABLE_INFO] : []),
    ];
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS app_data;
      CREATE TABLE app_data.photos__image_enriched (
        user_id text NOT NULL,
        record_id text NOT NULL,
        caption text,
        title text,
        date_taken_override text,
        updated_at text NOT NULL,
        node_id text NOT NULL,
        deleted_at text,
        PRIMARY KEY (user_id, record_id)
      );
      CREATE TABLE app_data.photos___starkeep_byte_coverage (
        user_id text NOT NULL,
        node_id text NOT NULL,
        hlc text NOT NULL,
        PRIMARY KEY (user_id, node_id)
      );
      INSERT INTO platform.app_syncable_namespaces (app_id, tables_json, files_enabled)
        VALUES ('${PHOTOS}', '${JSON.stringify(tables)}', ${filesEnabled});
    `);
    await createAppNodeWatermarks(pg, "app_data.photos__");
    if (filesEnabled) {
      // Column for column what `dsql-ddl.ts` creates for the reserved table.
      const reserved = FILE_RECORDS_COLUMNS.map(
        (c) => `${c.name} ${pgColumnType(c.type)}${c.notNull || c.primaryKey ? " NOT NULL" : ""}`,
      );
      const pks = FILE_RECORDS_COLUMNS.filter((c) => c.primaryKey).map((c) => c.name);
      await pg.exec(`
        CREATE TABLE app_data.photos__${FILE_RECORDS_TABLE} (
          user_id text NOT NULL,
          ${reserved.join(",\n          ")},
          updated_at text NOT NULL,
          node_id text NOT NULL,
          deleted_at text,
          PRIMARY KEY (user_id, ${pks.join(", ")})
        );
      `);
    }
  }

  /** A caption row as the phone's engine ships it. */
  function captionRow(recordId: string, caption: string, nodeId: string) {
    const timestamp = { wallTime: Date.now(), counter: 0, nodeId };
    return {
      timestamp,
      appId: PHOTOS,
      table: "image_enriched",
      op: "insert" as const,
      row: {
        record_id: recordId,
        caption,
        title: null,
        date_taken_override: null,
        updated_at: serializeHLC(timestamp),
        deleted_at: null,
      },
    };
  }

  it("syncs its own app's private rows on the app's channel, for its own user only", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables();
    const phoneA = await phoneOf(A);

    const pushed = await phoneA.call(
      "POST",
      "/sync/exchange",
      { watermarks: {}, appSyncableRows: [captionRow("r1", "A's cat", "phone-a")] },
      PHOTOS,
    );
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    const { rows } = await pg.query<{ user_id: string; caption: string }>(
      "SELECT user_id, caption FROM app_data.photos__image_enriched",
    );
    expect(rows).toEqual([{ user_id: A, caption: "A's cat" }]);

    // A second phone of A's pulls the row; B's phone pulls nothing.
    const pulledA = await (
      await phoneOf(A)
    ).call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS);
    expect(pulledA.status, JSON.stringify(pulledA.body)).toBe(200);
    const rowsA = pulledA.body["appSyncableRows"] as Array<{ row: { caption: string } }>;
    expect(rowsA.map((r) => r.row.caption)).toEqual(["A's cat"]);
    expect(pulledA.body["records"]).toEqual([]);

    const pulledB = await (
      await phoneOf(B)
    ).call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS);
    expect(pulledB.status, JSON.stringify(pulledB.body)).toBe(200);
    expect(pulledB.body["appSyncableRows"]).toEqual([]);
  });

  it("refuses common records and labels on the app's own channel, whole", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables();
    const phone = await phoneOf(A);
    const res = await phone.call(
      "POST",
      "/sync/exchange",
      {
        watermarks: {},
        appSyncableRows: [captionRow("r1", "smuggled", "phone-a")],
        labels: [
          {
            recordId: "r1",
            appId: PHOTOS,
            key: "album",
            value: "x",
            updatedAt: { wallTime: Date.now(), counter: 0, nodeId: "phone-a" },
            deletedAt: null,
          },
        ],
      },
      PHOTOS,
    );
    expect(res.status).toBe(403);
    expect((await pg.query("SELECT 1 FROM app_data.photos__image_enriched")).rows).toEqual([]);
  });

  /** A file row in Photos' reserved table, as the desktop's engine ships it. */
  function fileRow(userId: string, name: string, nodeId: string) {
    const timestamp = { wallTime: Date.now(), counter: 0, nodeId };
    const key = `apps/${PHOTOS}/${userId}/syncable/covers/${name}`;
    return {
      timestamp,
      appId: PHOTOS,
      table: FILE_RECORDS_TABLE,
      op: "insert" as const,
      row: {
        id: key,
        object_storage_key: key,
        content_hash: "e".repeat(64),
        mime_type: "image/jpeg",
        size_bytes: 3,
        original_filename: name,
        origin_app_id: PHOTOS,
        created_at: serializeHLC(timestamp),
        updated_at: serializeHLC(timestamp),
        deleted_at: null,
      },
    };
  }

  it("syncs captions on Photos' real namespace, files and all", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });

    // A's desktop, on the Photos channel, ships a cover image and a caption.
    const desktop = await call(
      A,
      "POST",
      "/sync/exchange",
      {
        watermarks: {},
        appSyncableRows: [
          fileRow(A, "cover.jpg", "desk-a"),
          captionRow("r1", "from desk", "desk-a"),
        ],
      },
      PHOTOS,
    );
    expect(desktop.status, JSON.stringify(desktop.body)).toBe(200);
    // A row that does not apply halts its author and still answers 200.
    expect(desktop.body["haltedAuthors"]).toBeUndefined();

    // A's phone pushes its own caption, then a second phone pulls everything.
    const pushed = await (
      await phoneOf(A)
    ).call(
      "POST",
      "/sync/exchange",
      { watermarks: {}, appSyncableRows: [captionRow("r2", "from phone", "phone-a")] },
      PHOTOS,
    );
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    expect(pushed.body["haltedAuthors"]).toBeUndefined();

    const pulled = await (
      await phoneOf(A)
    ).call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS);
    expect(pulled.status, JSON.stringify(pulled.body)).toBe(200);
    const rows = pulled.body["appSyncableRows"] as Array<{
      table: string;
      row: Record<string, unknown>;
    }>;
    expect(
      rows
        .filter((r) => r.table === "image_enriched")
        .map((r) => r.row["caption"])
        .sort(),
    ).toEqual(["from desk", "from phone"]);
    expect(rows.filter((r) => r.table === FILE_RECORDS_TABLE).map((r) => r.row["id"])).toEqual([
      `apps/${PHOTOS}/${A}/syncable/covers/cover.jpg`,
    ]);
    // The walk over the channel's bytes watermark ran, in Photos' schema.
    expect(pulled.body["responderByteWatermarks"]).toBeDefined();

    // B's phone, on the same namespace, pulls none of it.
    const forB = await (
      await phoneOf(B)
    ).call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS);
    expect(forB.status, JSON.stringify(forB.body)).toBe(200);
    expect(forB.body["appSyncableRows"]).toEqual([]);
  });

  it("refuses a file row naming another user's key on the app's channel", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });
    const res = await (
      await phoneOf(A)
    ).call(
      "POST",
      "/sync/exchange",
      { watermarks: {}, appSyncableRows: [fileRow(B, "theirs.jpg", "phone-a")] },
      PHOTOS,
    );
    expect(res.status).toBe(403);
    expect((await pg.query(`SELECT 1 FROM app_data.photos__${FILE_RECORDS_TABLE}`)).rows).toEqual(
      [],
    );
  });

  it("lists each user's own app files from the index, in sub-key order and by page", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });
    const register = async (userId: string, subKey: string) => {
      const res = await call(
        userId,
        "POST",
        `/app-data/files/${subKey}/record`,
        { contentHash: HASH, mimeType: "image/jpeg", sizeBytes: 3, originalFilename: "c.jpg" },
        PHOTOS,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const started = Date.now();
    await register(A, "covers/b.jpg");
    await register(A, "covers/a.jpg");
    await register(A, "styles/s.jpg");
    await register(B, "covers/z.jpg");

    const list = async (userId: string, query: Record<string, string>) => {
      const res = await handler(
        {
          ...as(userId, "GET", "/app-data/files", undefined, PHOTOS),
          queryStringParameters: query,
        },
        context,
      );
      expect(res.statusCode, res.body).toBe(200);
      return JSON.parse(res.body) as {
        files: Array<{ sub_key: string; size_bytes: number; created_at: string }>;
        truncated: boolean;
        page_token: string | null;
      };
    };

    const covers = await list(A, { prefix: "covers/" });
    expect(covers.files.map((f) => f.sub_key)).toEqual(["covers/a.jpg", "covers/b.jpg"]);
    expect(covers.files[0]!.size_bytes).toBe(3);
    // The registering node's clock, read back as an instant: not merely a
    // parseable date, but this test's own minute.
    expect(Math.abs(Date.parse(covers.files[0]!.created_at) - started)).toBeLessThan(60_000);

    const first = await list(A, { limit: "2" });
    expect(first.files.map((f) => f.sub_key)).toEqual(["covers/a.jpg", "covers/b.jpg"]);
    expect(first.truncated).toBe(true);
    const second = await list(A, { limit: "2", page_token: first.page_token! });
    expect(second.files.map((f) => f.sub_key)).toEqual(["styles/s.jpg"]);

    // B's listing holds B's file alone, under the same app.
    expect((await list(B, {})).files.map((f) => f.sub_key)).toEqual(["covers/z.jpg"]);
  });

  it("refuses a pushed file row whose created_at is not an HLC", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });
    // Read as an HLC, an ISO instant would list as 1970. The applier refuses
    // the row, which halts its author and still answers 200.
    const iso = fileRow(A, "iso.jpg", "desk-a");
    const pushed = await call(
      A,
      "POST",
      "/sync/exchange",
      {
        watermarks: {},
        appSyncableRows: [{ ...iso, row: { ...iso.row, created_at: "2026-10-27T00:00:00.000Z" } }],
      },
      PHOTOS,
    );
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    expect(pushed.body["haltedAuthors"]).toEqual(["desk-a"]);
    expect((await pg.query(`SELECT 1 FROM app_data.photos__${FILE_RECORDS_TABLE}`)).rows).toEqual(
      [],
    );
  });

  it("fails the listing loudly on a stored file row whose created_at is not an HLC", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });
    // The applier refuses such a row, so the test writes one around it: a row
    // stored before the refusal existed reaches the listing the same way.
    const registered = await call(
      A,
      "POST",
      "/app-data/files/covers/iso.jpg/record",
      { contentHash: HASH, mimeType: "image/jpeg", sizeBytes: 3, originalFilename: "iso.jpg" },
      PHOTOS,
    );
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const key = `apps/${PHOTOS}/${A}/syncable/covers/iso.jpg`;
    await pg.query(
      `UPDATE app_data.photos__${FILE_RECORDS_TABLE} SET created_at = $1 WHERE id = $2`,
      ["2026-10-27T00:00:00.000Z", key],
    );

    const res = await handler(
      { ...as(A, "GET", "/app-data/files", undefined, PHOTOS), queryStringParameters: {} },
      context,
    );
    expect(res.statusCode, res.body).toBe(500);
    expect(JSON.parse(res.body).error).toBe(
      `File index row ${key} has created_at "2026-10-27T00:00:00.000Z", not a serialized HLC`,
    );
  });

  it("refuses a labels-only push on the app's own channel", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables();
    const res = await (
      await phoneOf(A)
    ).call(
      "POST",
      "/sync/exchange",
      {
        watermarks: {},
        labels: [
          {
            recordId: "r1",
            appId: PHOTOS,
            key: "album",
            value: "x",
            updatedAt: { wallTime: Date.now(), counter: 0, nodeId: "phone-a" },
            deletedAt: null,
          },
        ],
      },
      PHOTOS,
    );
    expect(res.status).toBe(403);
    expect((await pg.query("SELECT 1 FROM common_data.record_labels")).rows).toEqual([]);
  });

  it("bounds the file and record routes on the app's channel by the app's grants", async () => {
    await registerPhotosMobile();
    await createPhotosPrivateTables({ filesEnabled: true });
    const photo = await aWritesAPhoto();
    await aWritesANote();
    const phone = await phoneOf(A);
    const on = (method: string, subPath: string, body?: unknown) =>
      phone.call(method, subPath, body, PHOTOS);
    const imageKey = `common-data/${A}/image/cc/${HASH}`;
    const noteKey = `common-data/${A}/document/dd/${"d".repeat(64)}`;

    expect((await on("GET", `/files/${imageKey}/stat`)).status).not.toBe(403);
    expect((await on("GET", `/files/${imageKey}/presign`)).status).not.toBe(403);
    expect((await on("GET", `/files/${noteKey}/stat`)).status).toBe(403);
    expect((await on("GET", `/files/${noteKey}/presign`)).status).toBe(403);
    expect((await on("POST", "/files/presign", { key: noteKey })).status).toBe(403);

    // The record list is the app's readable types, for its own user.
    const listed = await on("GET", "/data/records");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect((listed.body["records"] as Array<{ id: string }>).map((r) => r.id)).toEqual([photo]);
    // And a record write is no route a mobile app may call.
    expect(
      (
        await on("POST", "/data/records", {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: HASH,
          sizeBytes: 3,
          fileName: "cat.jpg",
        })
      ).status,
    ).toBe(403);
  });

  it("B's phone, with B's key, syncs none of A's photos", async () => {
    await registerPhotosMobile();
    await aWritesAPhoto();
    const phone = await phoneOf(B);
    const res = await phone.call("POST", "/sync/exchange", { watermarks: {} });
    expect(res.status).toBe(200);
    expect(res.body["records"]).toEqual([]);
  });

  it("creates and stops a public link for its own app, as its user, and not on Drive's channel", async () => {
    await registerPhotosMobile();
    await pg.exec(`INSERT INTO public_sharing.app_capabilities (app_id) VALUES ('${PHOTOS}')`);
    const phone = await phoneOf(A);
    const album = {
      source: { kind: "label", key: "album", value: "a".repeat(32) },
      title: "Summer",
    };

    const created = await phone.call("POST", "/data/public-shares", album, PHOTOS);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body["publicShare"] as { id: string };

    // The share is A's: A's session lists it, and B's does not.
    const listedByA = await call(A, "GET", "/data/public-shares", undefined, PHOTOS);
    expect((listedByA.body["publicShares"] as Array<{ id: string }>).map((s) => s.id)).toEqual([
      id,
    ]);
    const listedByB = await call(B, "GET", "/data/public-shares", undefined, PHOTOS);
    expect(listedByB.body["publicShares"]).toEqual([]);

    // The key may sync on Drive's channel, but publishes only as Photos.
    const onDrive = await phone.call("POST", "/data/public-shares", album);
    expect(onDrive.status).toBe(403);

    const stopped = await phone.call("DELETE", `/data/public-shares/${id}`, undefined, PHOTOS);
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(
      (await call(A, "GET", "/data/public-shares", undefined, PHOTOS)).body["publicShares"],
    ).toEqual([]);
  });

  describe("whose member loses common data and keeps the app on a list", () => {
    const NO_COMMON_DATA = {
      error: "This account has no common data on this cloud",
      code: "NO_COMMON_DATA",
    };
    const KEY = `common-data/${A}/image/cc/${HASH}`;
    const ALBUM = "a".repeat(32);
    const held = { server: "", phone: "", computer: "" };

    beforeEach(async () => {
      held.server = tokens[A]!;
      held.phone = mobileTokens[A]!;
      held.computer = deviceTokens[A]!;
      await registerPhotosMobile();
      await createPhotosPrivateTables({ filesEnabled: true });
      await pg.exec(`
        INSERT INTO public_sharing.app_capabilities (app_id) VALUES ('${PHOTOS}');
        INSERT INTO platform.accounts VALUES ('${A}', false);
        INSERT INTO platform.app_entitlements VALUES ('${A}', '${PHOTOS}');
      `);
      __resetAccountAppsForTests();
    });
    afterEach(() => {
      regain();
      __resetAccountAppsForTests();
    });

    /** The member's next tokens, after a cloud operator cleared "Common data". */
    async function lose(): Promise<void> {
      const none = { sub: A, "cognito:groups": [] };
      tokens[A] = await mintTestUserToken(none);
      mobileTokens[A] = await mintTestUserToken({ ...none, aud: MOBILE_CLIENT_ID });
      deviceTokens[A] = await mintTestUserToken({ ...none, aud: DEVICE_CLIENT_ID });
    }
    /** The member's tokens after the operator ticked the box again. */
    function regain(): void {
      tokens[A] = held.server;
      mobileTokens[A] = held.phone;
      deviceTokens[A] = held.computer;
    }
    const asPhotos = (method: string, subPath: string, body?: unknown) =>
      call(A, method, subPath, body, PHOTOS);
    const captions = async () =>
      (
        (await asPhotos("GET", "/app-data/db/image_enriched")).body["rows"] as
          | Array<{ caption: string }>
          | undefined
      )?.map((r) => r.caption);

    /** A photo with an album label, a public link to the album, and a caption of Photos' own. */
    async function fill(): Promise<{ id: string; link: string }> {
      const id = await aWritesAPhoto();
      const label = await asPhotos("POST", "/data/labels", {
        labels: [{ recordId: id, key: "album", value: ALBUM }],
      });
      expect(label.status, JSON.stringify(label.body)).toBe(200);
      const link = await asPhotos("POST", "/data/public-shares", {
        source: { kind: "label", key: "album", value: ALBUM },
        title: "Summer",
      });
      expect(link.status, JSON.stringify(link.body)).toBe(201);
      const row = await asPhotos("POST", "/app-data/db/image_enriched", {
        row: { record_id: id, caption: "A cat" },
      });
      expect(row.status, JSON.stringify(row.body)).toBe(200);
      return { id, link: (link.body["publicShare"] as { id: string }).id };
    }

    const commonData = async () => ({
      records: (await pg.query("SELECT * FROM common_data.records ORDER BY id")).rows,
      labels: (await pg.query("SELECT * FROM common_data.record_labels ORDER BY record_id")).rows,
      links: (await pg.query("SELECT * FROM public_sharing.public_shares ORDER BY id")).rows,
    });

    it("refuses every way to common data and serves the app's own rows (ACCESS-522, ACCESS-523)", async () => {
      const { id, link } = await fill();
      const before = await commonData();
      await lose();
      s3Mock.resetHistory();

      const photo = { type: "image/jpeg", contentHash: "e".repeat(64), sizeBytes: 3 };
      const requests: Array<[method: string, subPath: string, body?: unknown]> = [
        ["GET", "/data/types"],
        ["GET", "/data/records"],
        ["GET", `/data/records/${id}`],
        ["GET", `/data/records/${id}/file-url`],
        ["POST", "/data/records/file-urls", { ids: [id] }],
        ["POST", "/data/records", { ...photo, contentType: "image/jpeg", fileName: "x.jpg" }],
        ["DELETE", `/data/records/${id}`],
        ["GET", "/data/labels"],
        ["POST", "/data/labels", { labels: [{ recordId: id, key: "album", value: "other" }] }],
        ["GET", "/data/public-shares"],
        ["DELETE", `/data/public-shares/${link}`],
        ["GET", "/data/trash"],
        ["POST", "/files/presign", { key: KEY }],
        ["POST", "/files/presign", photo],
        ["POST", "/files/multipart/presign", { key: KEY, parts: [] }],
        ["POST", "/files/multipart/complete", { key: KEY, uploadId: "u", parts: [] }],
        ["GET", `/files/${KEY}/presign`],
        ["GET", `/files/${encodeURIComponent(KEY)}/presign`],
        ["GET", `/files/${KEY}/stat`],
        ["DELETE", `/files/${KEY}`],
      ];
      for (const [method, subPath, body] of requests) {
        const res = await asPhotos(method, subPath, body);
        expect(res, `${method} ${subPath}`).toEqual({ status: 403, body: NO_COMMON_DATA });
      }
      const batch = await asPhotos("POST", "/files/presign-batch", {
        items: [{ key: KEY, contentHash: HASH }],
      });
      expect(batch.body["answers"]).toEqual([{ key: KEY, status: "error", ...NO_COMMON_DATA }]);
      expect(s3Mock.calls()).toHaveLength(0);
      expect(await commonData()).toEqual(before);

      // The app's own rows, for the same person and through the same session.
      expect(await captions()).toEqual(["A cat"]);
      const written = await asPhotos("POST", "/app-data/db/image_enriched", {
        row: { record_id: "r2", caption: "A dog" },
      });
      expect(written.status, JSON.stringify(written.body)).toBe(200);
      expect((await captions())?.sort()).toEqual(["A cat", "A dog"]);
      // Nor does the app learn of a type that it could read for others.
      expect((await asPhotos("GET", "/data/access")).body).toMatchObject({
        allAccess: false,
        grants: [],
        labelKeys: ["album"],
      });
    });

    it("syncs the app's own channel alone, without a word about common data", async () => {
      await fill();
      await lose();
      const phone = await phoneOf(A);

      const drive = await phone.call("POST", "/sync/exchange", { watermarks: {} });
      expect(drive).toEqual({ status: 403, body: NO_COMMON_DATA });
      for (const exchange of [
        () => phone.call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS),
        () => asPhotos("POST", "/sync/exchange", { watermarks: {} }),
      ]) {
        const own = await exchange();
        expect(own.status, JSON.stringify(own.body)).toBe(200);
        expect((own.body["appSyncableRows"] as unknown[]).length).toBe(1);
        expect(own.body["records"]).toEqual([]);
        expect(JSON.stringify(own.body)).not.toContain(HASH);
      }

      // A file row that names a blob of common data would ask whether the cloud holds it.
      const row = fileRow(A, "cover.jpg", "phone-a");
      const planted = { ...row, row: { ...row.row, object_storage_key: KEY } };
      const ask = () =>
        asPhotos("POST", "/sync/exchange", {
          watermarks: { "phone-a": row.timestamp, "desk-a": row.timestamp },
          takesWinningVersions: true,
          appSyncableRows: [planted],
        });
      expect(await ask()).toEqual({ status: 403, body: NO_COMMON_DATA });
      // Also when the cloud holds a newer version of the row.
      const held = await asPhotos("POST", "/sync/exchange", {
        watermarks: {},
        appSyncableRows: [fileRow(A, "cover.jpg", "desk-a")],
      });
      expect(held.status, JSON.stringify(held.body)).toBe(200);
      expect(await ask()).toEqual({ status: 403, body: NO_COMMON_DATA });
    });

    // A changed program on the computer may send any of these requests.
    it("gives a computer the app's own data and nothing of the kept common data (ACCESS-1131)", async () => {
      const { id, link } = await fill();
      const before = await commonData();
      await lose();
      s3Mock.resetHistory();

      const photo = { type: "image/jpeg", contentHash: HASH, sizeBytes: 3 };
      const item = { key: KEY, contentHash: HASH };
      const part = { partNumber: 1, checksumSha256: "a".repeat(43) + "=" };
      const upload = { key: KEY, uploadId: "u", parts: [{ ...part, etag: "e" }] };
      const requests: Array<[method: string, subPath: string, body?: unknown]> = [
        ["GET", "/data/types"],
        ["GET", "/data/records"],
        ["GET", "/data/public-shares"],
        ["GET", `/data/public-shares/${link}`],
        ["POST", "/data/public-shares", { source: { kind: "record", recordId: id }, title: "x" }],
        ["PATCH", `/data/public-shares/${link}`, { title: "x" }],
        ["DELETE", `/data/public-shares/${link}`],
        ["POST", "/files/presign", item],
        ["POST", "/files/presign", photo],
        ["POST", "/files/multipart/presign", { ...item, parts: [part] }],
        ["POST", "/files/multipart/complete", upload],
        ["GET", `/files/${KEY}/presign`],
        ["GET", `/files/${encodeURIComponent(KEY)}/presign`],
        ["GET", `/files/${KEY}/stat`],
      ];
      for (const channel of [DRIVE, PHOTOS]) {
        for (const [method, subPath, body] of requests) {
          const res = await callAsDevice(A, method, subPath, body, channel);
          expect(res, `${channel}: ${method} ${subPath}`).toEqual({
            status: 403,
            body: NO_COMMON_DATA,
          });
          // A key that the cloud never held gets the same answer.
          const unknown = JSON.parse(
            JSON.stringify([subPath, body ?? null]).replaceAll(HASH, "9".repeat(64)),
          ) as [string, unknown];
          expect(
            await callAsDevice(A, method, unknown[0], unknown[1] ?? undefined, channel),
            `${channel}: ${method} ${unknown[0]}`,
          ).toEqual(res);
        }
        const head = await callAsDevice(A, "HEAD", `/files/${KEY}`, undefined, channel);
        expect(head, channel).toMatchObject({ status: 403 });
      }
      const items = { items: [item] };
      expect(await callAsDevice(A, "POST", "/files/presign-batch", items)).toEqual({
        status: 403,
        body: NO_COMMON_DATA,
      });
      const batch = await callAsDevice(A, "POST", "/files/presign-batch", items, PHOTOS);
      expect(batch.body["answers"]).toEqual([{ key: KEY, status: "error", ...NO_COMMON_DATA }]);

      // Drive's exchange, also with records, labels and a digest of the library.
      for (const body of [
        { watermarks: {} },
        { watermarks: {}, labels: [{ recordId: id, appId: PHOTOS, key: "album", value: "x" }] },
        { watermarks: {}, digest: {} },
      ]) {
        const drive = await callAsDevice(A, "POST", "/sync/exchange", body);
        expect(drive).toEqual({ status: 403, body: NO_COMMON_DATA });
      }
      expect(s3Mock.calls()).toHaveLength(0);
      expect(await commonData()).toEqual(before);

      // The app's own rows go both ways.
      const own = await callAsDevice(A, "POST", "/sync/exchange", { watermarks: {} }, PHOTOS);
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      expect(own.body["appSyncableRows"]).toHaveLength(1);
      expect(own.body["records"]).toEqual([]);
      expect(own.body["labels"] ?? []).toEqual([]);
      const pushed = await callAsDevice(
        A,
        "POST",
        "/sync/exchange",
        { watermarks: {}, appSyncableRows: [fileRow(A, "cover.jpg", "desk-a")] },
        PHOTOS,
      );
      expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
      const cover = `apps/${PHOTOS}/${A}/syncable/covers/cover.jpg`;
      const stat = await callAsDevice(A, "GET", `/files/${cover}/stat`, undefined, PHOTOS);
      expect(stat.status, JSON.stringify(stat.body)).toBe(200);
      expect(await commonData()).toEqual(before);
    });

    it("drops the records and labels that a computer pushes on the app's channel (ACCESS-1131)", async () => {
      const { id } = await fill();
      const before = await commonData();
      await lose();
      const updatedAt = { wallTime: Date.now() + 1000, counter: 0, nodeId: "desk-a" };
      const res = await callAsDevice(
        A,
        "POST",
        "/sync/exchange",
        {
          watermarks: {},
          labels: [
            { recordId: id, appId: PHOTOS, key: "album", value: "x", updatedAt, deletedAt: null },
          ],
        },
        PHOTOS,
      );
      expect(res.body["records"] ?? []).toEqual([]);
      expect(res.body["labels"] ?? []).toEqual([]);
      expect(await commonData()).toEqual(before);
    });

    // A changed program stored the row while the account held common data.
    it("says nothing about a common file that an older row of the app names (ACCESS-1131)", async () => {
      await fill();
      const row = fileRow(A, "cover.jpg", "desk-a");
      const planted = { ...row, row: { ...row.row, object_storage_key: KEY } };
      const stored = await callAsDevice(
        A,
        "POST",
        "/sync/exchange",
        { watermarks: {}, appSyncableRows: [planted] },
        PHOTOS,
      );
      expect(stored.status, JSON.stringify(stored.body)).toBe(200);
      await lose();

      const phone = await phoneOf(A);
      const exchanges = {
        "a computer": () => callAsDevice(A, "POST", "/sync/exchange", { watermarks: {} }, PHOTOS),
        "a phone": () => phone.call("POST", "/sync/exchange", { watermarks: {} }, PHOTOS),
        "the app's server": () => asPhotos("POST", "/sync/exchange", { watermarks: {} }),
      };
      const NO_FILE = Object.assign(new Error("NotFound"), { name: "NotFound" });
      for (const [door, exchange] of Object.entries(exchanges)) {
        const answers: unknown[] = [];
        for (const holds of [true, false]) {
          // Each answer starts from the same stored position.
          await pg.exec("DELETE FROM app_data.photos___starkeep_byte_coverage");
          s3Mock.reset();
          if (holds) s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 3 });
          else s3Mock.on(HeadObjectCommand).rejects(NO_FILE);
          const res = await exchange();
          expect(res.status, `${door}: ${JSON.stringify(res.body)}`).toBe(200);
          expect(res.body["responderByteWatermarks"], door).toBeDefined();
          expect(s3Mock.calls(), door).toHaveLength(0);
          answers.push(res.body);
        }
        expect(answers[0], door).toEqual(answers[1]);
      }
    });

    // The same exchanges against two clouds: one holds the file, and one does not.
    it("answers alike while the older row stays, changes and goes, over several pages (ACCESS-1131)", async () => {
      await fill();
      const NO_FILE = Object.assign(new Error("NotFound"), { name: "NotFound" });
      const at = (n: number) => ({ wallTime: 1_700_000_000_000 + n, counter: 0, nodeId: "desk-a" });
      /** A row of the app's file list with one time in all its places. */
      const rowAt = (n: number, name: string, over: Record<string, unknown> = {}) => {
        const entry = fileRow(A, name, "desk-a");
        const time = serializeHLC(at(n));
        const row = { ...entry.row, created_at: time, updated_at: time, ...over };
        return { ...entry, timestamp: at(n), row };
      };
      const cover = rowAt(2, "cover.jpg", { object_storage_key: KEY });
      const others = Array.from({ length: 6 }, (_, i) => rowAt(3 + i, `other-${i}.jpg`));

      const histories: unknown[][] = [];
      for (const holds of [true, false]) {
        regain();
        for (const table of ["sync_records", "node_watermarks", "byte_coverage"]) {
          await pg.exec(`DELETE FROM app_data.photos___starkeep_${table}`);
        }
        s3Mock.reset();
        s3Mock.on(HeadObjectCommand).callsFake(async ({ Key }: { Key: string }) => {
          if (Key === KEY && !holds) throw NO_FILE;
          return { ContentLength: 3 };
        });
        const send = async (over: object) => {
          const body = { watermarks: {}, ...over };
          const res = await callAsDevice(A, "POST", "/sync/exchange", body, PHOTOS);
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          return res.body;
        };
        await send({ appSyncableRows: [rowAt(1, "first.jpg"), cover, ...others] });
        await lose();
        s3Mock.resetHistory();

        const gone = { ...cover, op: "delete", timestamp: at(300), where: { id: cover.row.id } };
        histories.push([
          await send({}),
          await send({ limit: 1 }),
          await send({ limit: 2, watermarks: { "desk-a": at(1) } }),
          // Another field of the row, and an older version that loses.
          await send({ appSyncableRows: [rowAt(200, "cover.jpg", { mime_type: "image/png" })] }),
          await send({ appSyncableRows: [rowAt(1, "cover.jpg")], takesWinningVersions: true }),
          await send({ appSyncableRows: [{ ...gone, row: undefined }], requestDigest: true }),
          await send({ limit: 3 }),
        ]);
        const asked = s3Mock.commandCalls(HeadObjectCommand).map(({ args }) => args[0].input.Key);
        expect(asked).not.toContain(KEY);
      }
      for (const [step, answer] of histories[0]!.entries()) {
        expect(answer, `exchange ${step + 1}`).toEqual(histories[1]![step]);
      }
    });

    it("gives a computer nothing of an app that the list lacks (ACCESS-1138)", async () => {
      await fill();
      await lose();
      await pg.exec(`UPDATE platform.app_entitlements SET app_id = 'planner'`);
      __resetAccountAppsForTests();
      const cover = `apps/${PHOTOS}/${A}/syncable/covers/cover.jpg`;
      for (const [method, subPath, body] of [
        ["POST", "/sync/exchange", { watermarks: {} }],
        ["GET", `/files/${cover}/stat`],
        ["GET", `/files/${cover}/presign`],
        ["POST", "/files/presign", { key: cover, contentHash: HASH }],
        ["POST", "/push/ticket", { channels: [PHOTOS] }],
      ] as Array<[string, string, unknown?]>) {
        const res = await callAsDevice(A, method, subPath, body, PHOTOS);
        expect(res, `${method} ${subPath}`).toMatchObject({
          status: 403,
          body: { code: "APP_NOT_ALLOWED" },
        });
      }
    });

    it("finds everything again once the member has common data again (ACCESS-528)", async () => {
      const { id, link } = await fill();
      await lose();
      expect((await asPhotos("GET", "/data/records")).status).toBe(403);
      regain();
      const records = (await asPhotos("GET", "/data/records")).body["records"];
      expect((records as Array<{ id: string }>).map((r) => r.id)).toEqual([id]);
      const links = (await asPhotos("GET", "/data/public-shares")).body["publicShares"];
      expect((links as Array<{ id: string }>).map((s) => s.id)).toEqual([link]);
      expect(await captions()).toEqual(["A cat"]);
    });
  });

  it("creates no public link for an app that was not approved to publish", async () => {
    await registerPhotosMobile();
    const phone = await phoneOf(A);
    const res = await phone.call(
      "POST",
      "/data/public-shares",
      { source: { kind: "label", key: "album", value: "a".repeat(32) }, title: "Summer" },
      PHOTOS,
    );
    expect(res.status).toBe(403);
    expect(res.body["error"]).toMatch(/not approved to publish/);
  });
});

/**
 * The `starkeep/no-cloud` refusal over real SQL. The broker lists the marked
 * records from the labels side and reads their keys by id, so these cases
 * check what that read must exclude. Every client runs under the single-flight
 * guard in `"throw"` mode, so a route that overlapped its queries fails here.
 */
describe("the no-cloud refusal through the broker", () => {
  const hashOf = (c: string) => c.repeat(64);
  const keyOf = (c: string) => `common-data/${A}/image/${c}${c}/${hashOf(c)}`;
  const LABEL_HLC = serializeHLC({ wallTime: Date.UTC(2026, 0, 1), counter: 0, nodeId: "n" });

  /** A's photo under the hash `c` repeated, registered through the route. */
  async function aRegisters(c: string): Promise<string> {
    const res = await call(A, "POST", "/data/records", {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: hashOf(c),
      sizeBytes: 3,
      fileName: `${c}.jpg`,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body["record"] as { id: string }).id;
  }

  async function markNoCloud(recordId: string, options: { retracted?: boolean } = {}) {
    await pg.query(
      `INSERT INTO common_data.record_labels
         (user_id, record_id, app_id, key, value, record_type, created_at, updated_at, node_id, deleted_at)
       VALUES ($1, $2, 'starkeep', 'no-cloud', '', 'image/jpeg', $3, $3, 'n', $4)`,
      [A, recordId, LABEL_HLC, options.retracted ? LABEL_HLC : null],
    );
  }

  /** A second live record naming `recordId`'s key, as content addressing allows. */
  async function copyRecord(recordId: string, copyId: string) {
    await pg.query(
      `INSERT INTO common_data.records
         (user_id, id, type, created_at, updated_at, node_id, deleted_at, version,
          content_hash, object_storage_key, mime_type, size_bytes, original_filename,
          origin_app_id, parent_id, stand_in_role, fidelity, canonical_threshold,
          self_canonical, stand_in_slot)
         SELECT user_id, $2, type, created_at, updated_at, node_id, deleted_at, version,
                content_hash, object_storage_key, mime_type, size_bytes, 'copy.jpg',
                origin_app_id, parent_id, stand_in_role, fidelity, canonical_threshold,
                self_canonical, stand_in_slot
         FROM common_data.records WHERE user_id = $1 AND id = $3`,
      [A, copyId, recordId],
    );
  }

  async function presignBatch(keys: string[]) {
    const res = await call(A, "POST", "/files/presign-batch", {
      items: keys.map((key) => ({ key })),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return Object.fromEntries(
      (res.body["answers"] as Array<{ key: string; status: string }>).map((a) => [a.key, a.status]),
    );
  }

  /** From here on S3 holds no file, so each one is uploaded or declined. */
  function s3HoldsNothing() {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
  }

  it("refuses a key that any one of its live records marks, and only that key", async () => {
    // Key 1: two records share it, and the copy carries the label.
    const shared = await aRegisters("1");
    await copyRecord(shared, "copy-of-1");
    await markNoCloud("copy-of-1");
    // Key 2: the marked record is tombstoned.
    const tombstoned = await aRegisters("2");
    await markNoCloud(tombstoned);
    await pg.query(
      `UPDATE common_data.records SET deleted_at = $2 WHERE user_id = $1 AND id = $3`,
      [A, LABEL_HLC, tombstoned],
    );
    // Key 3: the label is retracted.
    await markNoCloud(await aRegisters("3"), { retracted: true });
    // Key 4: no record at all, and an orphaned label elsewhere.
    await markNoCloud("no-such-record");
    s3HoldsNothing();

    expect(await presignBatch([keyOf("1"), keyOf("2"), keyOf("3"), keyOf("4")])).toEqual({
      [keyOf("1")]: "refused",
      [keyOf("2")]: "signed",
      [keyOf("3")]: "signed",
      [keyOf("4")]: "signed",
    });
    expect((await call(A, "POST", "/files/presign", { key: keyOf("1") })).status).toBe(403);
    expect((await call(A, "POST", "/files/presign", { key: keyOf("3") })).status).toBe(200);
  });

  it("finds a marked record past the first page of no-cloud labels", async () => {
    await pg.query(
      `INSERT INTO common_data.record_labels
         (user_id, record_id, app_id, key, value, record_type, created_at, updated_at, node_id)
       SELECT $1, 'orphan-' || lpad(n::text, 4, '0'), 'starkeep', 'no-cloud', '', 'image/jpeg', $2, $2, 'n'
       FROM generate_series(1, 600) AS n`,
      [A, LABEL_HLC],
    );
    const id = await aRegisters("5");
    // Sorts after every orphan, so it lands on the last page.
    await copyRecord(id, "zzzz-marked");
    await markNoCloud("zzzz-marked");
    s3HoldsNothing();

    expect(await presignBatch([keyOf("5")])).toEqual({ [keyOf("5")]: "refused" });
  });

  it("counts marked files as held in the Drive walk, with one statement at a time", async () => {
    const marked = [await aRegisters("6"), await aRegisters("7"), await aRegisters("8")];
    for (const id of marked) await markNoCloud(id);
    s3HoldsNothing();

    const res = await call(A, "POST", "/sync/exchange", { watermarks: {} });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // S3 holds none of the three, yet the walk passes all of them.
    const watermarks = res.body["responderByteWatermarks"] as Record<string, HLCTimestamp>;
    const { rows } = await pg.query<{ node_id: string; updated_at: string }>(
      `SELECT node_id, max(updated_at) AS updated_at FROM common_data.records
       WHERE user_id = $1 GROUP BY node_id`,
      [A],
    );
    expect(rows).toHaveLength(1);
    expect(watermarks).toEqual({ [rows[0]!.node_id]: deserializeHLC(rows[0]!.updated_at) });
  });
});
