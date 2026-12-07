/**
 * The cloud's stand-in routes, against the exported handler with DSQL scripted.
 *
 * The rules are the shared planner's and are tested there and in the local
 * data server's tier-1 suite. What this pins is the cloud's wiring: the planner
 * runs, its refusals reach the response unchanged, the original's fidelity is
 * written before the stand-in, and a slot conflict at the index becomes the
 * same 409 the planner gives.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectTaggingCommand,
} from "@aws-sdk/client-s3";
import { serializeHLC, type DeploymentSettings } from "@starkeep/protocol-primitives";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import {
  CHILDREN_OF,
  STAND_INS_OF_PAGE,
  fakeDsqlWithGrants,
  recordRow,
  type FakeDsql,
  type LoggedQuery,
} from "./fake-dsql.js";
import { installUserTokenFixture } from "./user-token.js";
import { PRESENCE_MAX_CHECKS } from "../src/byte-presence.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

// A real key, so summary URLs are signed rather than refused.
const cfKeyPair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const CF_SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";
const SETTINGS_PARAM = "/teststack/platform/deployment-settings";

/** What the deployment-settings parameter holds for the next request: a document, none, or a failed read. */
let settingsParam: DeploymentSettings | null | "fail" = null;

/** How many times the cloud read the deployment-settings parameter. */
const settingsReads = (): number =>
  ssmMock.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === SETTINGS_PARAM)
    .length;

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let takeOverlapRefusals: HandlerModule["__takeOverlapRefusalsForTests"];
let resetSettingsCache: HandlerModule["_resetDeploymentSettingsCache"];
let userToken = "";

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "invalid.test.localdomain";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = CF_SIGNING_PARAM;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  takeOverlapRefusals = mod.__takeOverlapRefusalsForTests;
  resetSettingsCache = mod._resetDeploymentSettingsCache;
  ({ token: userToken } = await installUserTokenFixture());
});

afterAll(() => {
  setDbFactory(null);
});

afterEach(() => {
  // A refused overlap on a path that logs and carries on fails nothing else.
  expect(takeOverlapRefusals()).toEqual([]);
});

beforeEach(() => {
  ssmMock.reset();
  stsMock.reset();
  s3Mock.reset();
  settingsParam = null;
  resetSettingsCache();
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name?: string }) => {
    if (input.Name === SETTINGS_PARAM) {
      if (settingsParam === "fail") throw new Error("ThrottlingException");
      if (settingsParam === null) throw new ParameterNotFound({ message: "none", $metadata: {} });
      return { Parameter: { Value: JSON.stringify(settingsParam) } };
    }
    if (input.Name === CF_SIGNING_PARAM) {
      return {
        Parameter: {
          Value: JSON.stringify({
            keyPairId: "K2TESTKEYPAIRID",
            domain: "d1234testcdn.cloudfront.net",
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
  s3Mock.on(HeadObjectCommand).resolves({});
});

function request(
  appId: string,
  method: string,
  subPath: string,
  query?: Record<string, string>,
): APIGatewayEvent {
  const headers = signRequest({ appId, hmacSecret: `secret-${appId}`, method, path: subPath });
  return {
    rawPath: `/apps/${appId}${subPath}`,
    requestContext: { http: { method } },
    headers: { ...headers, "X-Starkeep-User-Token": userToken },
    ...(query ? { queryStringParameters: query } : {}),
  };
}

function post(appId: string, body: unknown, path = "/data/records"): APIGatewayEvent {
  const bodyStr = JSON.stringify(body);
  const headers = signRequest({
    appId,
    hmacSecret: `secret-${appId}`,
    method: "POST",
    path,
    body: bodyStr,
  });
  return {
    rawPath: `/apps/${appId}${path}`,
    requestContext: { http: { method: "POST" } },
    headers: { ...headers, "X-Starkeep-User-Token": userToken },
    body: bodyStr,
  };
}

const GRANTS = [
  { type_id: "image/jpeg", access: "readwrite" },
  { type_id: "image/avif", access: "readwrite" },
];
const PARENT_ID = "01PARENT000000000000000000";
const HASH = "c".repeat(64);
const RECORDS_INSERT = /insert into "shared"\."records"/;
const GET_BY_ID = /from "shared"\."records" where "id" = \$1/;
const LIVE_STAND_IN = /from "shared"\."records" where "parent_id" = \$1 and "stand_in_role" = \$2/;
/** A serialized deletion reading, for a row that has to read as tombstoned. */
const TOMBSTONE_HLC = serializeHLC({ wallTime: Date.UTC(2026, 9, 1), counter: 0, nodeId: "cloud" });

function parentRow(over: Record<string, unknown> = {}) {
  return recordRow({
    id: PARENT_ID,
    type: "image/jpeg",
    size_bytes: 8 * 1024 * 1024,
    fidelity: 6000,
    // Stamped with the default, as the cloud stamps every original it applies.
    // An unstamped original is `awaiting-stamp` and takes no stand-in, so the
    // cases about that state pass `canonical_threshold: null` themselves.
    canonical_threshold: 4272,
    ...over,
  });
}

function standInBody(over: Record<string, unknown> = {}) {
  return {
    type: "image/avif",
    contentType: "image/avif",
    contentHash: HASH,
    sizeBytes: 3000,
    fileName: "image-thumb_cat.jpg",
    parentId: PARENT_ID,
    standIn: { role: "smaller", fidelity: 640 },
    ...over,
  };
}

/** The column values of an insert, keyed by column name. */
function inserted(q: LoggedQuery): Record<string, unknown> {
  const columns = /insert into "shared"\."records" \(([^)]*)\)/
    .exec(q.text)![1]!
    .split(",")
    .map((c) => c.trim().replace(/"/g, ""));
  return Object.fromEntries(columns.map((c, i) => [c, q.values[i]]));
}

describe("POST /data/records with a stand-in", () => {
  it("creates a smaller stand-in with its role, fidelity and slot", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, [parentRow()])
      .on(LIVE_STAND_IN, [])
      .on(RECORDS_INSERT, []);
    setDbFactory(db);
    const res = await handler(post("si1", standInBody()), context);
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).record).toMatchObject({ stand_in_role: "smaller", fidelity: 640 });
    const inserts = db.calls(RECORDS_INSERT).map(inserted);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      stand_in_role: "smaller",
      fidelity: 640,
      stand_in_slot: "640",
      parent_id: PARENT_ID,
    });
  });

  it("records the original's fidelity before the stand-in", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, [parentRow({ fidelity: null, origin_app_id: "drive" })])
      .on(LIVE_STAND_IN, [])
      .on(RECORDS_INSERT, []);
    setDbFactory(db);
    const res = await handler(post("si2", standInBody({ parentFidelity: 5000 })), context);
    expect(res.statusCode).toBe(201);
    const inserts = db.calls(RECORDS_INSERT).map(inserted);
    expect(inserts.map((i) => i.id)).toEqual([PARENT_ID, expect.any(String)]);
    expect(inserts[0]).toMatchObject({
      fidelity: 5000,
      origin_app_id: "drive",
      version: 2,
      stand_in_slot: null,
    });
    expect(inserts[1]).toMatchObject({ stand_in_role: "smaller" });
  });

  it("returns the planner's refusal unchanged, writing nothing", async () => {
    const db = fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parentRow()]).on(LIVE_STAND_IN, []);
    setDbFactory(db);
    const res = await handler(
      post("si3", standInBody({ standIn: { role: "smaller", fidelity: 500 } })),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      error: "InvalidStandIn",
      code: "not-a-standard-size",
    });
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it("answers 409 naming the stand-in that holds the slot", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, [parentRow()])
      .on(LIVE_STAND_IN, (q) =>
        q.values.includes("smaller")
          ? [
              recordRow({
                id: "01OCCUPANT0000000000000000",
                type: "image/avif",
                parent_id: PARENT_ID,
                stand_in_role: "smaller",
                fidelity: 640,
              }),
            ]
          : [],
      );
    setDbFactory(db);
    const res = await handler(post("si4", standInBody()), context);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      error: "StandInExists",
      existing: "01OCCUPANT0000000000000000",
    });
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it("turns a slot conflict at the index into the same 409", async () => {
    let raced = false;
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, [parentRow()])
      .on(LIVE_STAND_IN, () =>
        raced
          ? [
              recordRow({
                id: "01WINNER000000000000000000",
                type: "image/avif",
                parent_id: PARENT_ID,
                stand_in_role: "smaller",
                fidelity: 640,
              }),
            ]
          : [],
      )
      .on(RECORDS_INSERT, () => {
        raced = true;
        throw new Error(
          'duplicate key value violates unique constraint "uq_records_stand_in_slot"',
        );
      });
    setDbFactory(db);
    const res = await handler(post("si5", standInBody()), context);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      error: "StandInExists",
      existing: "01WINNER000000000000000000",
    });
  });

  it("stores an original's own fidelity", async () => {
    const db = fakeDsqlWithGrants(GRANTS).on(RECORDS_INSERT, []);
    setDbFactory(db);
    const res = await handler(
      post("si6", {
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash: HASH,
        sizeBytes: 3,
        fidelity: 4000,
      }),
      context,
    );
    expect(res.statusCode).toBe(201);
    expect(inserted(db.calls(RECORDS_INSERT)[0]!)).toMatchObject({
      fidelity: 4000,
      stand_in_role: null,
    });
  });

  it("refuses a fidelity on a record outside the stand-in categories", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "document/pdf", access: "readwrite" }]));
    const res = await handler(
      post("si7", {
        type: "document/pdf",
        contentType: "application/pdf",
        contentHash: HASH,
        sizeBytes: 3,
        fidelity: 4,
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe("fidelity-outside-stand-in-category");
  });
});

const SMALL_ID = "01SMALL0000000000000000000";
const CANONICAL_ID = "01CANONICAL000000000000000";
function smallRow() {
  return recordRow({
    id: SMALL_ID,
    type: "image/avif",
    parent_id: PARENT_ID,
    stand_in_role: "smaller",
    fidelity: 640,
    object_storage_key: `shared/test-user/image/dd/${"d".repeat(64)}`,
  });
}
function canonicalRow() {
  return recordRow({
    id: CANONICAL_ID,
    type: "image/avif",
    parent_id: PARENT_ID,
    stand_in_role: "canonical",
    fidelity: 4272,
    object_storage_key: `shared/test-user/image/ee/${"e".repeat(64)}`,
  });
}

describe("GET /data/records", () => {
  it("leaves stand-ins out of the page and describes them on their original", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(STAND_INS_OF_PAGE, [smallRow(), canonicalRow()])
      .on(/select \* from "shared"\."records"/, [parentRow()]);
    setDbFactory(db);
    const res = await handler(request("ls1", "GET", "/data/records"), context);
    expect(res.statusCode).toBe(200);
    const page = db
      .calls(/select \* from "shared"\."records"/)
      .find((q) => !STAND_INS_OF_PAGE.test(q.text))!;
    expect(page.text).toMatch(/"stand_in_role" is null/);
    const record = JSON.parse(res.body).records[0];
    expect(record.stand_ins.status).toBe("archivable");
    expect(
      record.stand_ins.sizes.map((s: { fidelity: number; placement: string }) => [
        s.fidelity,
        s.placement,
      ]),
    ).toEqual([
      [320, "missing"],
      [640, "cloud"],
      [1280, "missing"],
      [2560, "missing"],
      [4272, "cloud"],
    ]);
  });

  it("drops the collapse for include=stand-ins", async () => {
    const db = fakeDsqlWithGrants(GRANTS).on(/select \* from "shared"\."records"/, [smallRow()]);
    setDbFactory(db);
    const res = await handler(
      request("ls2", "GET", "/data/records", { include: "stand-ins" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    for (const q of db.calls(/select \* from "shared"\."records"/)) {
      expect(q.text).not.toMatch(/"stand_in_role" is null/);
    }
  });

  it("signs a URL on each existing size for include=stand-in-urls", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(STAND_INS_OF_PAGE, [smallRow()])
      .on(/select \* from "shared"\."records"/, [parentRow()]);
    setDbFactory(db);
    const res = await handler(
      request("ls3", "GET", "/data/records", { include: "stand-in-urls" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const sizes = JSON.parse(res.body).records[0].stand_ins.sizes as Array<{
      fidelity: number;
      url?: string;
    }>;
    // Existing sizes are signed against the platform distribution; missing
    // sizes have nothing to sign.
    expect(sizes.find((s) => s.fidelity === 640)!.url).toMatch(
      /^https:\/\/d1234testcdn\.cloudfront\.net\/shared\/test-user\/image\//,
    );
    expect(sizes.find((s) => s.fidelity === 320)!.url).toBeUndefined();
  });
});

describe("GET /data/records/:id/content-url", () => {
  it("refuses a size off the standard set", async () => {
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parentRow()]));
    const res = await handler(
      request("cu1", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "500" }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("NotAStandardSize");
  });

  it("answers 404 with the summary for a size nobody produced", async () => {
    setDbFactory(
      fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parentRow()]).on(STAND_INS_OF_PAGE, [smallRow()]),
    );
    const res = await handler(
      request("cu2", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "1280" }),
      context,
    );
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: "SizeNotProduced", fidelity: 1280 });
  });

  it("refuses to read a record the caller cannot read", async () => {
    setDbFactory(
      fakeDsqlWithGrants([{ type_id: "image/avif", access: "readwrite" }]).on(GET_BY_ID, [
        parentRow(),
      ]),
    );
    const res = await handler(
      request("cu3", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "640" }),
      context,
    );
    expect(res.statusCode).toBe(404);
  });
});

describe("DELETE /data/records/:id", () => {
  it("tombstones the original's stand-ins and derived records with it", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(CHILDREN_OF, [smallRow(), canonicalRow()])
      .on(GET_BY_ID, [parentRow()])
      .on(/update "shared"\."records" set "deleted_at"/, []);
    setDbFactory(db);
    const res = await handler(request("del1", "DELETE", `/data/records/${PARENT_ID}`), context);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).ids).toEqual([SMALL_ID, CANONICAL_ID, PARENT_ID]);
    const tombstoned = db
      .calls(/update "shared"\."records" set "deleted_at"/)
      // The id is the last caller value; the owner predicate follows it.
      .map((q) => q.values[q.values.length - 2]);
    expect(tombstoned).toEqual([SMALL_ID, CANONICAL_ID, PARENT_ID]);
  });

  it("refuses the canonical stand-in alone while its original is live", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, (q) => (q.values.includes(CANONICAL_ID) ? [canonicalRow()] : [parentRow()]))
      .on(/update "shared"\."records" set "deleted_at"/, []);
    setDbFactory(db);
    const res = await handler(request("del2", "DELETE", `/data/records/${CANONICAL_ID}`), context);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("CanonicalStandIn");
    expect(db.calls(/update "shared"\."records" set "deleted_at"/)).toHaveLength(0);
  });
});

describe("GET /data/records/:id/content-url, signed", () => {
  it("names the stand-in served and signs its URL", async () => {
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(GET_BY_ID, (q) => (q.values.includes(SMALL_ID) ? [smallRow()] : [parentRow()]))
        .on(STAND_INS_OF_PAGE, [smallRow()]),
    );
    const res = await handler(
      request("cu4", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "640" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      record_id: SMALL_ID,
      type: "image/avif",
      fidelity: 640,
      role: "smaller",
      url: expect.stringMatching(/^https:\/\/d1234testcdn\.cloudfront\.net\//),
    });
  });

  it("refuses to hand out an archived self-canonical original", async () => {
    const own = parentRow({ fidelity: 2000 });
    setDbFactory(
      fakeDsqlWithGrants(GRANTS, [
        {
          object_storage_key: own["object_storage_key"],
          state: "archived",
          tier: "DEEP_ARCHIVE",
          expected_latency_hours: 12,
          ready_at_ms: null,
          updated_at_ms: 0,
        },
      ]).on(GET_BY_ID, [own]),
    );
    const res = await handler(
      request("cu5", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "canonical" }),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("ObjectArchived");
  });
});

describe("the platform's archiving decision", () => {
  const SHARING =
    /from "shared"\."records" where "object_storage_key" = \$1 and "deleted_at" is null/;
  const LABELS_BY_IDS = /from "shared"\."record_labels" where "record_id" in/;
  const PARENT_KEY = parentRow()["object_storage_key"] as string;

  function tagsWritten(): Array<{ key: string; tags: Record<string, string> }> {
    return s3Mock.commandCalls(PutObjectTaggingCommand).map((call) => {
      const input = call.args[0].input;
      const tagSet = (input.Tagging as { TagSet: Array<{ Key: string; Value: string }> }).TagSet;
      return { key: input.Key!, tags: Object.fromEntries(tagSet.map((t) => [t.Key, t.Value])) };
    });
  }

  it("tags the original once its canonical stand-in lands", async () => {
    let inserted = false;
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, [parentRow()])
      .on(LIVE_STAND_IN, () => (inserted ? [canonicalRow()] : []))
      .on(SHARING, [parentRow()])
      .on(LABELS_BY_IDS, [])
      .on(RECORDS_INSERT, () => {
        inserted = true;
        return [];
      });
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const res = await handler(
      post("ar1", standInBody({ standIn: { role: "canonical", fidelity: 4272 } })),
      context,
    );
    expect(res.statusCode).toBe(201);
    expect(tagsWritten()).toEqual([
      { key: PARENT_KEY, tags: { "starkeep:intent": "archive", "starkeep:ladder": "complete" } },
    ]);
  });

  it("tags the original when the cloud's walk finds the canonical's bytes after its row", async () => {
    // Rows reach the cloud ahead of their files, so the decision taken when
    // the canonical's row applied found no bytes and tagged nothing. The bytes
    // then arrive through a presigned PUT this handler never sees. The next
    // exchange's walk over the cloud's files is where the cloud learns of
    // them, and it re-decides there. Found by the tier-3 journey.
    const recordStamp = serializeHLC({
      wallTime: Date.UTC(2026, 0, 1),
      counter: 0,
      nodeId: "test",
    });
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, (q) => (q.values.includes(CANONICAL_ID) ? [canonicalRow()] : [parentRow()]))
      .on(LIVE_STAND_IN, [canonicalRow()])
      .on(SHARING, [parentRow()])
      .on(LABELS_BY_IDS, [])
      .on(/"app_starkeep_drive"\."_starkeep_byte_coverage"/, [])
      .on(/select "node_id", max\("updated_at"\).*from "shared"\."node_watermarks_records" /, [
        { node_id: "test", max_updated_at: recordStamp },
      ])
      // The walk's scan above the stored bytes watermark, which is empty.
      .on(/select \* from "shared"\."records"/, [canonicalRow()]);
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const bodyStr = JSON.stringify({ watermarks: {}, limit: 0 });
    const appId = "starkeep-drive";
    const headers = signRequest({
      appId,
      hmacSecret: `secret-${appId}`,
      method: "POST",
      path: "/sync/exchange",
      body: bodyStr,
    });

    const res = await handler(
      {
        rawPath: `/apps/${appId}/sync/exchange`,
        requestContext: { http: { method: "POST" } },
        headers: { ...headers, "X-Starkeep-User-Token": userToken },
        body: bodyStr,
      },
      context,
    );

    expect(res.statusCode, res.body).toBe(200);
    expect(tagsWritten()).toEqual([
      { key: PARENT_KEY, tags: { "starkeep:intent": "archive", "starkeep:ladder": "complete" } },
    ]);
  });

  it("tags every original whose canonical the walk passes", async () => {
    // Two canonicals pass in one walk, so the files-held hook reads two
    // records. Reading them concurrently on the request's one client is the
    // overlap the single-flight guard refuses; the hook swallows the refusal,
    // and neither original would be tagged. The suite's overlap check fails
    // that case too.
    const recordStamp = serializeHLC({
      wallTime: Date.UTC(2026, 0, 1),
      counter: 0,
      nodeId: "test",
    });
    const SECOND_PARENT_ID = "01PARENT000000000000000002";
    const SECOND_PARENT_KEY = `shared/test-user/image/dd/${"d".repeat(64)}`;
    const secondParent = parentRow({ id: SECOND_PARENT_ID, object_storage_key: SECOND_PARENT_KEY });
    const secondCanonical = recordRow({
      id: "01CANONICAL000000000000002",
      type: "image/avif",
      parent_id: SECOND_PARENT_ID,
      stand_in_role: "canonical",
      fidelity: 4272,
      object_storage_key: `shared/test-user/image/ff/${"f".repeat(64)}`,
    });
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, (q) => {
        if (q.values.includes(CANONICAL_ID)) return [canonicalRow()];
        if (q.values.includes(secondCanonical["id"])) return [secondCanonical];
        if (q.values.includes(SECOND_PARENT_ID)) return [secondParent];
        return [parentRow()];
      })
      .on(LIVE_STAND_IN, (q) =>
        q.values.includes(SECOND_PARENT_ID) ? [secondCanonical] : [canonicalRow()],
      )
      .on(SHARING, (q) => (q.values.includes(SECOND_PARENT_KEY) ? [secondParent] : [parentRow()]))
      .on(LABELS_BY_IDS, [])
      .on(/"app_starkeep_drive"\."_starkeep_byte_coverage"/, [])
      .on(/select "node_id", max\("updated_at"\).*from "shared"\."node_watermarks_records" /, [
        { node_id: "test", max_updated_at: recordStamp },
      ])
      // The walk's scan, and the hook's read of the records it passed.
      .on(/select \* from "shared"\."records"/, [canonicalRow(), secondCanonical]);
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const bodyStr = JSON.stringify({ watermarks: {}, limit: 0 });
    const appId = "starkeep-drive";
    const headers = signRequest({
      appId,
      hmacSecret: `secret-${appId}`,
      method: "POST",
      path: "/sync/exchange",
      body: bodyStr,
    });

    const res = await handler(
      {
        rawPath: `/apps/${appId}/sync/exchange`,
        requestContext: { http: { method: "POST" } },
        headers: { ...headers, "X-Starkeep-User-Token": userToken },
        body: bodyStr,
      },
      context,
    );

    expect(res.statusCode, res.body).toBe(200);
    const complete = { "starkeep:intent": "archive", "starkeep:ladder": "complete" };
    expect(tagsWritten()).toEqual(
      expect.arrayContaining([
        { key: PARENT_KEY, tags: complete },
        { key: SECOND_PARENT_KEY, tags: complete },
      ]),
    );
    expect(tagsWritten()).toHaveLength(2);
  });

  it("tags nothing for a smaller stand-in", async () => {
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(GET_BY_ID, [parentRow()])
        .on(LIVE_STAND_IN, [])
        .on(RECORDS_INSERT, []),
    );
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const res = await handler(post("ar2", standInBody()), context);
    expect(res.statusCode).toBe(201);
    expect(tagsWritten()).toEqual([]);
  });

  it("clears the tags when an app asks not to archive, even with only a read grant", async () => {
    const hlc = serializeHLC({ wallTime: Date.UTC(2026, 0, 1), counter: 0, nodeId: "test" });
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
      .on(/from "shared"\."app_label_keys"/, [])
      .on(/from "shared"\."records" where "id" in/, [parentRow()])
      .on(GET_BY_ID, [parentRow()])
      .on(SHARING, [parentRow()])
      .on(LIVE_STAND_IN, [canonicalRow()])
      .on(LABELS_BY_IDS, [
        {
          record_id: PARENT_ID,
          app_id: "viewer",
          key: "do-not-archive",
          value: "",
          record_type: "image/jpeg",
          created_at: hlc,
          updated_at: hlc,
          node_id: "test",
          deleted_at: null,
        },
      ])
      .on(/insert into "shared"\."record_labels"/, []);
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const bodyStr = JSON.stringify({ labels: [{ recordId: PARENT_ID, key: "do-not-archive" }] });
    const res = await handler(
      {
        rawPath: "/apps/viewer/data/labels",
        requestContext: { http: { method: "POST" } },
        headers: {
          ...signRequest({
            appId: "viewer",
            hmacSecret: "secret-viewer",
            method: "POST",
            path: "/data/labels",
            body: bodyStr,
          }),
          "X-Starkeep-User-Token": userToken,
        },
        body: bodyStr,
      },
      context,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(tagsWritten()).toEqual([{ key: PARENT_KEY, tags: {} }]);
  });

  it("clears the tags when the original is deleted", async () => {
    // The transition is performed by a bucket lifecycle rule whose clock runs on
    // object age with no view of any record, so a tag left behind after a delete
    // fires on schedule and lands bytes nothing references in Deep Archive, owing a
    // 180-day minimum. Delete time is the only moment the platform still holds the
    // decision — and only the cloud holds the tags.
    let deleted = false;
    const db = fakeDsqlWithGrants(GRANTS)
      .on(CHILDREN_OF, [])
      .on(GET_BY_ID, () => [parentRow(deleted ? { deleted_at: TOMBSTONE_HLC } : {})])
      // After the delete, nothing live shares the object.
      .on(SHARING, () => (deleted ? [] : [parentRow()]))
      .on(LABELS_BY_IDS, [])
      .on(/update "shared"\."records" set "deleted_at"/, () => {
        deleted = true;
        return [];
      });
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const res = await handler(request("delt", "DELETE", `/data/records/${PARENT_ID}`), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(tagsWritten()).toEqual([{ key: PARENT_KEY, tags: {} }]);
  });

  it("tags the original again when its delete is taken back", async () => {
    // The mirror of the delete's untagging: the restore brings the original
    // and its canonical stand-in back, so the original meets the archive
    // conditions again, and only the cloud holds the tags.
    let inserts = 0;
    const db = fakeDsqlWithGrants(GRANTS)
      .on(GET_BY_ID, () => [parentRow(inserts === 0 ? { deleted_at: TOMBSTONE_HLC } : {})])
      .on(/where "parent_id" = \$1 and "deleted_at" is not null/, [
        { ...canonicalRow(), deleted_at: TOMBSTONE_HLC },
      ])
      // No live canonical holds the slot until the cascade writes it back.
      .on(LIVE_STAND_IN, () => (inserts >= 2 ? [canonicalRow()] : []))
      .on(SHARING, [parentRow()])
      .on(LABELS_BY_IDS, [])
      .on(RECORDS_INSERT, () => {
        inserts += 1;
        return [];
      });
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const res = await handler(
      request("rest", "POST", `/data/records/${PARENT_ID}/restore`),
      context,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ restored: true, ids: [PARENT_ID, CANONICAL_ID] });
    expect(tagsWritten()).toEqual([
      { key: PARENT_KEY, tags: { "starkeep:intent": "archive", "starkeep:ladder": "complete" } },
    ]);
  });

  it("leaves the tags alone when a live record still shares the object", async () => {
    // Object keys name bytes, so two records holding one file under two names share
    // an object. The tag is a fact about the object, not about either record.
    let deleted = false;
    const db = fakeDsqlWithGrants(GRANTS)
      .on(CHILDREN_OF, [])
      .on(GET_BY_ID, () => [parentRow(deleted ? { deleted_at: TOMBSTONE_HLC } : {})])
      .on(SHARING, [parentRow({ id: "01SIBLINGSIBLINGSIBLINGSB" })])
      .on(LABELS_BY_IDS, [])
      .on(/update "shared"\."records" set "deleted_at"/, () => {
        deleted = true;
        return [];
      });
    setDbFactory(db);
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    const res = await handler(request("delt2", "DELETE", `/data/records/${PARENT_ID}`), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(tagsWritten()).toEqual([]);
  });
});

describe("POST /data/records/:id/fidelity", () => {
  function report(appId: string, id: string, fidelity: unknown): APIGatewayEvent {
    const bodyStr = JSON.stringify({ fidelity });
    const path = `/data/records/${id}/fidelity`;
    return {
      rawPath: `/apps/${appId}${path}`,
      requestContext: { http: { method: "POST" } },
      headers: {
        ...signRequest({
          appId,
          hmacSecret: `secret-${appId}`,
          method: "POST",
          path,
          body: bodyStr,
        }),
        "X-Starkeep-User-Token": userToken,
      },
      body: bodyStr,
    };
  }

  it("writes the original's fidelity as a platform write", async () => {
    const db = fakeDsqlWithGrants(GRANTS)
      // Unmeasured and unstamped: the report records both, so the cloud reads
      // the deployment's settings to know what to stamp with.
      .on(GET_BY_ID, [
        parentRow({ fidelity: null, canonical_threshold: null, origin_app_id: "drive" }),
      ])
      .on(LIVE_STAND_IN, [])
      .on(/from "shared"\."records" where "object_storage_key" = \$1 and "deleted_at" is null/, [
        parentRow(),
      ])
      .on(/from "shared"\."record_labels" where "record_id" in/, [])
      .on(RECORDS_INSERT, []);
    setDbFactory(db);
    const res = await handler(report("fr1", PARENT_ID, 6000), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      id: PARENT_ID,
      fidelity: 6000,
      canonical_threshold: 4272,
      recorded: true,
    });
    expect(inserted(db.calls(RECORDS_INSERT)[0]!)).toMatchObject({
      fidelity: 6000,
      canonical_threshold: 4272,
      origin_app_id: "drive",
    });
    // The stamp is read from the deployment's settings first.
    expect(settingsReads()).toBe(1);
  });

  it("answers 409 for a disagreeing report", async () => {
    const db = fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parentRow({ fidelity: 6000 })]);
    setDbFactory(db);
    const res = await handler(report("fr2", PARENT_ID, 5000), context);
    expect(res.statusCode).toBe(409);
    expect(settingsReads()).toBe(0);
  });
});

/**
 * The cloud reads the deployment's settings only for a request that stamps an
 * original. A request that stamps reads first, through a cache that lasts a
 * minute; every other request skips the read.
 */
describe("reading the deployment's settings", () => {
  const SETTINGS_ID = "01SETTINGS0000000000000000";
  const hlc = { wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "peer" };

  function exchange(body: unknown): APIGatewayEvent {
    const appId = "starkeep-drive";
    const bodyStr = JSON.stringify(body);
    const path = "/sync/exchange";
    return {
      rawPath: `/apps/${appId}${path}`,
      requestContext: { http: { method: "POST" } },
      headers: {
        ...signRequest({
          appId,
          hmacSecret: `secret-${appId}`,
          method: "POST",
          path,
          body: bodyStr,
        }),
        "X-Starkeep-User-Token": userToken,
      },
      body: bodyStr,
    };
  }

  /** An original as a peer ships it: a fidelity, and the stamp it knew. */
  function shippedOriginal(canonicalThreshold: number | null) {
    return {
      id: SETTINGS_ID.replace("SETTINGS", "ORIGINAL"),
      kind: "data",
      type: "image/jpeg",
      originAppId: "photos",
      createdAt: hlc,
      updatedAt: hlc,
      deletedAt: null,
      version: 1,
      contentHash: HASH,
      objectStorageKey: `shared/test-user/image/cc/${HASH}`,
      mimeType: "image/jpeg",
      sizeBytes: 8 * 1024 * 1024,
      originalFilename: null,
      parentId: null,
      standInRole: null,
      fidelity: 6000,
      canonicalThreshold,
    };
  }

  /** A store that answers every exchange query with nothing. */
  function emptyStore(): FakeDsql {
    const db = fakeDsqlWithGrants(GRANTS)
      .on(RECORDS_INSERT, [])
      .otherwise(/from "shared"\."records"/, [])
      .otherwise(/from "shared"\."record_\w+_metadata"/, []);
    setDbFactory(db);
    return db;
  }

  it("reads them before a Drive exchange applies an unstamped original", async () => {
    const db = emptyStore();
    const res = await handler(
      exchange({ watermarks: {}, records: [shippedOriginal(null)] }),
      context,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(settingsReads()).toBe(1);
    expect(db.calls(RECORDS_INSERT).length).toBeGreaterThan(0);
  });

  it("skips them for a Drive exchange with nothing to stamp", async () => {
    for (const body of [{ watermarks: {} }, { watermarks: {}, records: [shippedOriginal(4272)] }]) {
      emptyStore();
      const res = await handler(exchange(body), context);
      expect(res.statusCode, res.body).toBe(200);
      expect(settingsReads(), JSON.stringify(body)).toBe(0);
    }
  });

  it("reads them for a record write that stamps, and skips them otherwise", async () => {
    emptyStore();
    await handler(
      post("rs1", {
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash: HASH,
        sizeBytes: 3,
        fidelity: 4000,
      }),
      context,
    );
    expect(settingsReads()).toBe(1);

    ssmMock.resetHistory();
    resetSettingsCache();
    emptyStore();
    await handler(
      post("rs2", {
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash: HASH,
        sizeBytes: 3,
      }),
      context,
    );
    expect(settingsReads()).toBe(0);
  });

  it("skips them for a listing", async () => {
    emptyStore();
    const res = await handler(request("rs3", "GET", "/data/records"), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(settingsReads()).toBe(0);
  });
});

/**
 * The reap route acquires the retention window itself.
 *
 * Every other settings-derived value reaches its durable consumer through a
 * stamp, written on a path that reads the settings first. The window has no
 * stamp: nothing records "reaped under a guess" and nothing corrects it later.
 * So the route reads the settings on the request that reaps, rather than
 * applying whatever an earlier request left in this execution environment's
 * cache — which on a cold one is the 30-day default.
 *
 * See `~/projects/starkeep/design-settings-read-at-point-of-use-2026-10-07.md`.
 */
describe("POST /data/reap — the window it applies", () => {
  const TOMBSTONE_SCAN = /"deleted_at" is not null/;

  function reap(): FakeDsql {
    const db = fakeDsqlWithGrants(GRANTS)
      // Nothing is past any cutoff, so the report's window is the whole of what
      // this pass decided.
      .on(TOMBSTONE_SCAN, [])
      .otherwise(/from "shared"\."records"/, []);
    setDbFactory(db);
    return db;
  }

  function reapRequest(): APIGatewayEvent {
    const appId = "starkeep-drive";
    const path = "/data/reap";
    const body = JSON.stringify({ dryRun: true });
    return {
      rawPath: `/apps/${appId}${path}`,
      requestContext: { http: { method: "POST" } },
      headers: {
        ...signRequest({ appId, hmacSecret: `secret-${appId}`, method: "POST", path, body }),
        "X-Starkeep-User-Token": userToken,
      },
      body,
    };
  }

  async function report(_db: FakeDsql): Promise<Record<string, unknown>> {
    const res = await handler(reapRequest(), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(settingsReads()).toBe(1);
    return JSON.parse(res.body) as Record<string, unknown>;
  }

  it("applies the window the owner chose, on an environment that has stamped nothing", async () => {
    // The bug this pins: the route used to read a cache no reap-path code fills,
    // so a cold environment reaped to 30 days under a library whose owner chose
    // a year, destroying bytes still inside the window the Trash promised.
    settingsParam = { trash: { retentionDays: 365 } };
    const db = reap();
    expect(await report(db)).toMatchObject({ retentionDays: 365, reaped: [] });
  });

  it("reaps nothing when the deployment's settings cannot be read", async () => {
    // The value is unknown — and the cloud's `cloudConfigured: () => false`,
    // which says the defaults are its value for stamping, does not answer for
    // the window.
    settingsParam = "fail";
    const db = reap();
    const body = await report(db);
    expect(body).toMatchObject({ retentionDays: null, reaped: [], reclaimedBytes: 0 });
    expect((body["retentionProblems"] as string[]).join()).toMatch(/ThrottlingException/);
    // Nothing was enumerated, because the pass refused before looking.
    expect(db.calls(TOMBSTONE_SCAN)).toHaveLength(0);
  });

  it("applies the platform default when the operator has set no value", async () => {
    const db = reap();
    expect(await report(db)).toMatchObject({ retentionDays: 30 });
  });
});

/**
 * GET /data/trash answers the window any app may read, as local-data-server's
 * route does. An app that mirrors records needs it to know how often it must
 * reconcile; Drive needs it to print a removal date.
 */
describe("GET /data/trash", () => {
  function trash(appId = "rs3"): Promise<{ statusCode: number; body: string }> {
    setDbFactory(fakeDsqlWithGrants(GRANTS));
    return handler(request(appId, "GET", "/data/trash"), context);
  }

  it("answers the window the owner chose, to an ordinary app", async () => {
    settingsParam = { trash: { retentionDays: 90 } };
    const res = await trash();
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      retention_days: 90,
      default_retention_days: 30,
      knows_library_value: true,
    });
    expect(settingsReads()).toBe(1);
  });

  it("answers the default when the operator set none", async () => {
    const res = await trash();
    expect(JSON.parse(res.body)).toMatchObject({ retention_days: 30, knows_library_value: true });
  });

  it("answers null when the deployment's settings cannot be read", async () => {
    settingsParam = "fail";
    const res = await trash();
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      retention_days: null,
      knows_library_value: false,
    });
  });
});

/**
 * GET /apps/starkeep-drive/deployment/settings — the document every node and
 * the phone read, answered from SSM before any app role is assumed.
 */
describe("GET /deployment/settings", () => {
  function settingsRequest(appId: string): APIGatewayEvent {
    const path = "/deployment/settings";
    return {
      rawPath: `/apps/${appId}${path}`,
      requestContext: { http: { method: "GET" } },
      headers: {
        ...signRequest({ appId, hmacSecret: `secret-${appId}`, method: "GET", path, body: "" }),
        "X-Starkeep-User-Token": userToken,
      },
      body: "",
    };
  }

  it("answers the document, without assuming an app role", async () => {
    settingsParam = { trash: { retentionDays: 90 } };
    const res = await handler(settingsRequest("starkeep-drive"), context);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ settings: { trash: { retentionDays: 90 } } });
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  it("answers null when no document is set", async () => {
    const res = await handler(settingsRequest("starkeep-drive"), context);
    expect(JSON.parse(res.body)).toEqual({ settings: null });
  });

  it("reuses one read for a minute", async () => {
    settingsParam = { trash: { retentionDays: 90 } };
    await handler(settingsRequest("starkeep-drive"), context);
    await handler(settingsRequest("starkeep-drive"), context);
    expect(settingsReads()).toBe(1);
  });

  it("answers 503 when SSM cannot be read, and reads again next time", async () => {
    settingsParam = "fail";
    const res = await handler(settingsRequest("starkeep-drive"), context);
    expect(res.statusCode).toBe(503);
    settingsParam = { trash: { retentionDays: 7 } };
    const again = await handler(settingsRequest("starkeep-drive"), context);
    expect(JSON.parse(again.body)).toEqual({ settings: { trash: { retentionDays: 7 } } });
  });

  it("is Drive's route only", async () => {
    const res = await handler(settingsRequest("photos"), context);
    expect(res.statusCode).toBe(404);
  });
});

// ---- Whether a shared file has reached S3 -----------------------------------
//
// A row travels ahead of its file, so the cloud can list a record whose bytes
// are still on the phone. The lazy reads check before they sign: at or below
// Drive's bytes watermark by trust, above it by a HEAD. Each case names its own
// keys, because the cloud remembers a key it found for the life of the module.
describe("reads of a file not uploaded yet", () => {
  const COVERAGE = /from "app_starkeep_drive"\."_starkeep_byte_coverage"/;
  const LISTING = /select \* from "shared"\."records"/;
  const LAZY = { include: "stand-in-urls" };

  /** A parent and its 640 stand-in, each under a key no other case uses. */
  function pair(tag: string, over: Record<string, unknown> = {}) {
    const parentKey = `shared/test-user/image/${tag}/${tag.repeat(32)}`;
    const smallKey = `shared/test-user/image/${tag}/${tag.repeat(31)}ff`;
    return {
      parentKey,
      smallKey,
      parent: parentRow({ object_storage_key: parentKey, ...over }),
      small: { ...smallRow(), object_storage_key: smallKey } as Record<string, unknown>,
    };
  }

  /** S3 holds exactly these keys. */
  function s3Holds(keys: readonly string[]) {
    s3Mock.on(HeadObjectCommand).callsFake(async (input: { Key?: string }) => {
      if (keys.includes(input.Key!)) return {};
      throw Object.assign(new Error("NotFound"), {
        name: "NotFound",
        $metadata: { httpStatusCode: 404 },
      });
    });
  }

  const headed = () =>
    s3Mock.commandCalls(HeadObjectCommand).map((c) => c.args[0].input.Key as string);

  function sizeOf(body: string, fidelity: number) {
    return (
      JSON.parse(body).records[0].stand_ins.sizes as Array<{
        fidelity: number;
        url?: string;
        awaiting_upload?: true;
      }>
    ).find((s) => s.fidelity === fidelity)!;
  }

  it("withholds the URL of a size above the watermark that S3 lacks, and says it is coming", async () => {
    const { parent, small } = pair("a1");
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]));
    const res = await handler(request("bp1", "GET", "/data/records", LAZY), context);
    expect(res.statusCode).toBe(200);
    expect(sizeOf(res.body, 640)).toMatchObject({ awaiting_upload: true });
    expect(sizeOf(res.body, 640).url).toBeUndefined();
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "awaiting-upload" });
  });

  it("signs a size above the watermark once S3 holds it", async () => {
    const { parent, small, parentKey, smallKey } = pair("a2");
    s3Holds([parentKey, smallKey]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]));
    const res = await handler(request("bp2", "GET", "/data/records", LAZY), context);
    expect(sizeOf(res.body, 640).url).toMatch(/^https:\/\/d1234testcdn\.cloudfront\.net\//);
    expect(sizeOf(res.body, 640).awaiting_upload).toBeUndefined();
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "instant" });
  });

  it("signs a size at the watermark without asking S3", async () => {
    const { parent, small } = pair("a3");
    s3Holds([]);
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(COVERAGE, [{ node_id: "test", hlc: small["updated_at"] }])
        .on(STAND_INS_OF_PAGE, [small])
        .on(LISTING, [parent]),
    );
    const res = await handler(request("bp3", "GET", "/data/records", LAZY), context);
    expect(sizeOf(res.body, 640).url).toMatch(/^https:\/\/d1234testcdn\.cloudfront\.net\//);
    expect(headed()).toEqual([]);
  });

  it("checks nothing on the bulk library list, which signs nothing", async () => {
    const { parent, small } = pair("a4");
    s3Holds([]);
    const db = fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]);
    setDbFactory(db);
    const res = await handler(request("bp4", "GET", "/data/records"), context);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "instant" });
    expect(headed()).toEqual([]);
    expect(db.calls(COVERAGE)).toEqual([]);
  });

  it("marks the files S3 lacks on a list that asks for presence, and signs nothing", async () => {
    const { parent, small, smallKey } = pair("c1");
    s3Holds([smallKey]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]));
    const res = await handler(
      request("bpc1", "GET", "/data/records", { include: "presence" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "awaiting-upload" });
    expect(sizeOf(res.body, 640)).not.toHaveProperty("awaiting_upload");
    expect(sizeOf(res.body, 640).url).toBeUndefined();
  });

  it("marks a size S3 lacks as awaiting upload on a list that asks for presence", async () => {
    const { parent, small, parentKey } = pair("c2");
    s3Holds([parentKey]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]));
    const res = await handler(
      request("bpc2", "GET", "/data/records", { include: "presence" }),
      context,
    );
    expect(sizeOf(res.body, 640)).toMatchObject({ awaiting_upload: true });
    expect(sizeOf(res.body, 640).url).toBeUndefined();
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "instant" });
  });

  it("checks no size the caller may not read on a list that asks for presence", async () => {
    const { parent, small, parentKey } = pair("c3");
    const foreignKey = `shared/test-user/video/c3/${"c3".repeat(31)}ff`;
    s3Holds([parentKey]);
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(STAND_INS_OF_PAGE, [{ ...small, object_storage_key: foreignKey }])
        .on(LISTING, [parent]),
    );
    const res = await handler(
      request("bpc3", "GET", "/data/records", { include: "presence" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(headed()).not.toContain(foreignKey);
    expect(sizeOf(res.body, 640)).not.toHaveProperty("awaiting_upload");
  });

  /** A page of `n` originals, each with a 640 stand-in, under keys no other case uses. */
  function library(tag: string, n: number) {
    const key = (i: number, part: string) => {
      const hash = `${tag}${part}${String(i).padStart(4, "0")}`.padEnd(64, "0");
      return `shared/test-user/image/${hash.slice(0, 2)}/${hash}`;
    };
    const parents = Array.from({ length: n }, (_, i) =>
      parentRow({
        id: `01LIB${tag}${String(i).padStart(4, "0")}`.padEnd(26, "0"),
        object_storage_key: key(i, "a"),
      }),
    );
    const smalls = parents.map((p, i) => ({
      ...smallRow(),
      id: `01SML${tag}${String(i).padStart(4, "0")}`.padEnd(26, "0"),
      parent_id: p["id"],
      object_storage_key: key(i, "b"),
    }));
    return { parents, smalls };
  }

  it("lists a settled 500-photo library with presence without asking S3", async () => {
    const { parents, smalls } = library("e1", 500);
    s3Holds([]);
    const db = fakeDsqlWithGrants(GRANTS)
      .on(COVERAGE, [{ node_id: "test", hlc: parents[0]!["updated_at"] }])
      .on(STAND_INS_OF_PAGE, smalls)
      .on(LISTING, parents);
    setDbFactory(db);
    const res = await handler(
      request("bpe1", "GET", "/data/records", { include: "presence", limit: "500" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const records = JSON.parse(res.body).records as Array<{ availability: unknown }>;
    expect(records).toHaveLength(500);
    expect(records.every((r) => JSON.stringify(r.availability) === '{"state":"instant"}')).toBe(
      true,
    );
    expect(db.calls(COVERAGE)).toHaveLength(1);
    expect(headed()).toEqual([]);
  });

  it("asks S3 at most the cap on a 500-photo list with presence whose files all wait", async () => {
    const { parents, smalls } = library("e2", 500);
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, smalls).on(LISTING, parents));
    const res = await handler(
      request("bpe2", "GET", "/data/records", { include: "presence", limit: "500" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(headed()).toHaveLength(PRESENCE_MAX_CHECKS);
  });

  it("marks every file past the cap awaiting upload on a list with presence whose files all wait", async () => {
    const { parents, smalls } = library("e4", 500);
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, smalls).on(LISTING, parents));
    const res = await handler(
      request("bpe4", "GET", "/data/records", { include: "presence", limit: "500" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const records = JSON.parse(res.body).records as Array<{
      availability: unknown;
      stand_ins: { sizes: Array<{ fidelity: number; awaiting_upload?: true }> };
    }>;
    expect(records).toHaveLength(500);
    const unmarked = records.filter(
      (r) =>
        JSON.stringify(r.availability) !== '{"state":"awaiting-upload"}' ||
        r.stand_ins.sizes.find((s) => s.fidelity === 640)?.awaiting_upload !== true,
    );
    expect(unmarked).toHaveLength(0);
  });

  it("marks a size past the cap awaiting upload, and an original it found present, on a list with presence", async () => {
    const { parents, smalls } = library("e5", 500);
    s3Holds([...parents, ...smalls].map((r) => r["object_storage_key"] as string));
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, smalls).on(LISTING, parents));
    const res = await handler(
      request("bpe5", "GET", "/data/records", { include: "presence", limit: "500" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const records = JSON.parse(res.body).records as Array<{
      availability: unknown;
      stand_ins: { sizes: Array<{ fidelity: number; awaiting_upload?: true }> };
    }>;
    // The originals take the first 500 checks and the sizes the last 12.
    expect(records.every((r) => JSON.stringify(r.availability) === '{"state":"instant"}')).toBe(
      true,
    );
    const awaiting = records.filter(
      (r) => r.stand_ins.sizes.find((s) => s.fidelity === 640)?.awaiting_upload === true,
    );
    expect(awaiting).toHaveLength(500 - (PRESENCE_MAX_CHECKS - 500));
  });

  it("lists with presence when S3 throttles the check, and marks the unchecked files awaiting upload", async () => {
    const { parent, small } = pair("e3");
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("SlowDown"), {
        name: "SlowDown",
        $metadata: { httpStatusCode: 503 },
      }),
    );
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, [small]).on(LISTING, [parent]));
    const res = await handler(
      request("bpe3", "GET", "/data/records", { include: "presence" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).records[0].availability).toEqual({ state: "awaiting-upload" });
    expect(sizeOf(res.body, 640)).toMatchObject({ awaiting_upload: true });
  });

  it("signs a size past the cap unchecked on the lazy read, as before the check existed", async () => {
    const { parents, smalls } = library("e6", 500);
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(STAND_INS_OF_PAGE, smalls).on(LISTING, parents));
    const res = await handler(
      request("bpe6", "GET", "/data/records", { ...LAZY, limit: "500" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const records = JSON.parse(res.body).records as Array<{
      stand_ins: { sizes: Array<{ fidelity: number; url?: string }> };
    }>;
    const signed = records.filter((r) =>
      r.stand_ins.sizes.find((s) => s.fidelity === 640)?.url?.startsWith("https://"),
    );
    expect(signed).toHaveLength(500 - (PRESENCE_MAX_CHECKS - 500));
  });

  it("marks a derived child S3 lacks as awaiting upload, and signs one it holds", async () => {
    const { parent, parentKey } = pair("a0");
    const poster = recordRow({
      id: "01POSTER000000000000000000",
      type: "image/jpeg",
      parent_id: PARENT_ID,
      object_storage_key: `shared/test-user/image/a0/${"a0".repeat(31)}01`,
    });
    const skim = recordRow({
      id: "01SKIM00000000000000000000",
      type: "image/jpeg",
      parent_id: PARENT_ID,
      object_storage_key: `shared/test-user/image/a0/${"a0".repeat(31)}02`,
    });
    s3Holds([parentKey, skim["object_storage_key"] as string]);
    const label = (recordId: string, value: string) => ({
      record_id: recordId,
      app_id: "photos",
      key: "derived",
      value,
      record_type: "image/jpeg",
      created_at: parent["created_at"],
      updated_at: parent["updated_at"],
      deleted_at: null,
      node_id: "test",
    });
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(/from "shared"\."records" where "parent_id" in \(.*\) and "deleted_at" is null/, [
          poster,
          skim,
        ])
        .on(/from "shared"\."record_labels" where "record_id" in/, [
          label(poster["id"] as string, "poster"),
          label(skim["id"] as string, "skim"),
        ])
        .on(/from "shared"\."record_image_metadata"/, [
          { record_id: poster["id"], width: 1280, height: 720 },
          { record_id: skim["id"], width: 640, height: 360 },
        ])
        .on(LISTING, [parent]),
    );
    const res = await handler(
      request("bp0", "GET", "/data/records", { ...LAZY, variant: "photos/derived" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const candidates = JSON.parse(res.body).records[0].variant_candidates as Array<{
      id: string;
      url?: string;
      awaiting_upload?: true;
      url_lifetime?: unknown;
    }>;
    const byId = new Map(candidates.map((c) => [c.id, c]));
    expect(byId.get("01POSTER000000000000000000")).toMatchObject({ awaiting_upload: true });
    expect(byId.get("01POSTER000000000000000000")!.url).toBeUndefined();
    expect(byId.get("01POSTER000000000000000000")!.url_lifetime).toBeUndefined();
    expect(byId.get("01SKIM00000000000000000000")!.url).toMatch(/^https:\/\/d1234testcdn/);
  });

  it("refuses a content read at a size S3 lacks with AwaitingUpload", async () => {
    const { parent, small, parentKey } = pair("a5");
    s3Holds([parentKey]);
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(GET_BY_ID, (q) => (q.values.includes(SMALL_ID) ? [small] : [parent]))
        .on(STAND_INS_OF_PAGE, [small]),
    );
    const res = await handler(
      request("bp5", "GET", `/data/records/${PARENT_ID}/content-url`, { size: "640" }),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      error: "AwaitingUpload",
      availability: { state: "awaiting-upload" },
    });
  });

  it("refuses a file-url read of an original S3 lacks with AwaitingUpload", async () => {
    const { parent } = pair("a6");
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parent]));
    const res = await handler(
      request("bp6", "GET", `/data/records/${PARENT_ID}/file-url`),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("AwaitingUpload");
  });

  it("signs a file-url read of an original at the watermark without asking S3", async () => {
    const { parent } = pair("a7");
    s3Holds([]);
    setDbFactory(
      fakeDsqlWithGrants(GRANTS)
        .on(COVERAGE, [{ node_id: "test", hlc: parent["updated_at"] }])
        .on(GET_BY_ID, [parent]),
    );
    const res = await handler(
      request("bp7", "GET", `/data/records/${PARENT_ID}/file-url`),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).url).toMatch(/^https:\/\/d1234testcdn\.cloudfront\.net\//);
    expect(headed()).toEqual([]);
  });

  it("reports the original's availability on the record route", async () => {
    const { parent } = pair("a8");
    s3Holds([]);
    setDbFactory(fakeDsqlWithGrants(GRANTS).on(GET_BY_ID, [parent]));
    const res = await handler(request("bp8", "GET", `/data/records/${PARENT_ID}`), context);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).record.availability).toEqual({ state: "awaiting-upload" });
  });

  it("omits an id from the batch file-urls whose file S3 lacks, and names it", async () => {
    const { parent } = pair("a9");
    const other = pair("b1", { id: "01OTHER0000000000000000000" });
    s3Holds([other.parentKey]);
    setDbFactory(
      fakeDsqlWithGrants(GRANTS).on(/from "shared"\."records" where "id" in/, [
        parent,
        other.parent,
      ]),
    );
    const res = await handler(
      post("bp9", { ids: [PARENT_ID, "01OTHER0000000000000000000"] }, "/data/records/file-urls"),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Object.keys(body.urls)).toEqual(["01OTHER0000000000000000000"]);
    expect(body.awaitingUpload).toEqual([PARENT_ID]);
  });
});
