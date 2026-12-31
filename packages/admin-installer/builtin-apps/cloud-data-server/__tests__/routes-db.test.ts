/**
 * DB-level route tests (plan §10 session-2 slice): grants parity on the
 * records/metadata routes, register 409/dedup, the sync-exchange channel
 * split, and /app-data CRUD — all against the exported handler with DSQL
 * replaced through the __setDatabaseClientFactoryForTests seam and S3/SSM/STS
 * mocked with aws-sdk-client-mock. DSQL-specific semantics stay Tier 3.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  S3Client,
  HeadObjectCommand,
  PutObjectTaggingCommand,
  RestoreObjectCommand,
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import { appSyncableTableInfo, FILE_RECORDS_TABLE_INFO } from "@starkeep/common-data-api";
import { installUserTokenFixture, TEST_USER_ID } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { currentPlatformState } from "./platform-state-fixtures.js";
import { __setPlatformStateReaderForTests } from "../src/platform-state.js";
import { CLOUD_MIGRATION_CATALOG } from "../../../src/dsql-migrations/catalog";
import { dataRecordObjectKey, serializeHLC } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import {
  CHILDREN_OF,
  NO_CLOUD_LABELS,
  STAND_INS_OF_PAGE,
  fakeDsqlWithGrants,
  noCloudLabelRow,
  recordRow,
  writtenRecord,
} from "./fake-dsql.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

// Real RSA key pair so the CloudFront signer produces valid signatures in the
// common-data file-url tests. The public half is unused here (CloudFront would
// verify it) — we only need a well-formed private key.
const cfKeyPair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const CF_DOMAIN = "d1234testcdn.cloudfront.net";
const CF_KEY_PAIR_ID = "K2TESTKEYPAIRID";
const CF_SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let takeOverlapRefusals: HandlerModule["__takeOverlapRefusalsForTests"];
let exchangeKeyRefusal: HandlerModule["exchangeKeyRefusal"];
let namesCommonDataBlob: HandlerModule["namesCommonDataBlob"];

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = CF_SIGNING_PARAM;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  takeOverlapRefusals = mod.__takeOverlapRefusalsForTests;
  exchangeKeyRefusal = mod.exchangeKeyRefusal;
  namesCommonDataBlob = mod.namesCommonDataBlob;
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
  // Auth is exercised in handler-auth.test.ts; here every request signs
  // correctly. The handler's module-level caches make most of these mocks
  // hit only on each app's first request, which is fine.
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name?: string }) => {
    if (input.Name === CF_SIGNING_PARAM) {
      return {
        Parameter: {
          Value: JSON.stringify({
            keyPairId: CF_KEY_PAIR_ID,
            domain: CF_DOMAIN,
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
});

// Every route below sits behind the broker's end-user gate, so each request
// carries a valid ID token alongside its HMAC. The gate itself is examined in
// handler-auth.test.ts; here it is setup.
let userToken = "";
beforeAll(async () => {
  ({ token: userToken } = await installUserTokenFixture());
});

function signedEvent(args: {
  appId: string;
  method: string;
  subPath: string;
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayEvent {
  const isBodyless = args.method === "GET" || args.method === "HEAD";
  const bodyStr = args.body === undefined ? undefined : JSON.stringify(args.body);
  const headers = signRequest({
    appId: args.appId,
    hmacSecret: `secret-${args.appId}`,
    method: args.method,
    path: args.subPath,
    ...(isBodyless ? {} : { body: bodyStr }),
  });
  return {
    rawPath: `/apps/${args.appId}${args.subPath}`,
    requestContext: { http: { method: args.method } },
    headers: { ...SYNC_HEADERS, ...headers, "X-Starkeep-User-Token": userToken },
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    ...(args.query ? { queryStringParameters: args.query } : {}),
  };
}

function bodyOf(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

const RECORDS_SELECT = /select \* from "common_data"\."records"/;
/** A read of records by id, as the no-cloud lookup reads the marked records. */
const RECORDS_BY_IDS = /from "common_data"\."records" where "id" in/;
const RECORDS_INSERT = /insert into "common_data"\."records"/;
/** The `/data/types` histogram: one `GROUP BY type` over the readable rows. */
const RECORDS_TYPE_COUNTS =
  /count\(\*\).*from "common_data"\."records".*group by "common_data"\."records"\."type"/;
// The responder's coverage-watermark summary, read from the records' node
// watermarks on every exchange.
const RECORDS_NODE_WATERMARKS =
  /select "node_id", max\("updated_at"\).*from "common_data"\."node_watermarks_records" /;
const VALID_HASH = "b".repeat(64);
/** Matches `recordRow`'s stamp, so a seeded label deserializes like a real one. */
const TEST_HLC_FOR_LABELS = serializeHLC({
  wallTime: Date.UTC(2026, 0, 1),
  counter: 0,
  nodeId: "test",
});

/** The row a `common_data.records` insert wrote, as column → value. */
function insertedRow(q: { text: string; values: unknown[] }): Record<string, unknown> {
  const columns = /insert into "common_data"\."records" \(([^)]+)\) values/.exec(q.text);
  if (!columns) throw new Error(`not a records insert: ${q.text}`);
  const names = columns[1]!.split(",").map((c) => c.trim().replace(/"/g, ""));
  return Object.fromEntries(names.map((n, i) => [n, q.values[i]]));
}

describe("grants parity on records routes", () => {
  it("403s an explicit ?type= outside the readable set without querying records", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "gp1",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ type: "audio/mp3" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(db.calls(RECORDS_SELECT)).toHaveLength(0);
  });

  it("returns empty records for a grantless app without scanning", async () => {
    const db = fakeDsqlWithGrants([]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "gp2", method: "GET", subPath: "/data/records" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ records: [], hasMore: false, nextCursor: null });
    expect(db.calls(RECORDS_SELECT)).toHaveLength(0);
  });

  it("constrains an untyped scan to the readable types and maps rows", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
      RECORDS_SELECT,
      [recordRow({ id: "rec-1", type: "image/jpeg", mime_type: "image/jpeg" })],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "gp3", method: "GET", subPath: "/data/records" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    expect(body.records).toHaveLength(1);
    expect(body.records[0]).toMatchObject({
      id: "rec-1",
      type: "image/jpeg",
      category: "image",
      mime_type: "image/jpeg",
    });
    // The IN filter carries exactly the readable extensions.
    expect(db.calls(RECORDS_SELECT)[0]!.values).toContain("image/jpeg");
  });

  it("GET /data/types short-circuits with no grants and counts by type otherwise", async () => {
    const dbNone = fakeDsqlWithGrants([]);
    setDbFactory(dbNone);
    const resNone = await handler(
      signedEvent({ appId: "gp4", method: "GET", subPath: "/data/types" }),
      context,
    );
    expect(bodyOf(resNone)).toEqual({ types: [], total: 0 });
    expect(dbNone.calls(RECORDS_SELECT)).toHaveLength(0);

    // The route aggregates in SQL now, so the fake answers the `GROUP BY`
    // rather than handing back rows for the handler to tally. Counting a page
    // in JavaScript is exactly the bug this route had: past the 10,000-row
    // materialization cap it reported the cap as the total.
    const dbSome = fakeDsqlWithGrants([
      { type_id: "image/jpeg", access: "read" },
      { type_id: "image/png", access: "read" },
    ]).on(RECORDS_TYPE_COUNTS, [
      { type: "image/jpeg", count: "2", latest_updated_at: TEST_HLC_FOR_LABELS },
      { type: "image/png", count: "1", latest_updated_at: TEST_HLC_FOR_LABELS },
    ]);
    setDbFactory(dbSome);
    const resSome = await handler(
      signedEvent({ appId: "gp5", method: "GET", subPath: "/data/types" }),
      context,
    );
    const body = bodyOf(resSome) as { types: unknown[]; total: number };
    expect(body.total).toBe(3);
    expect(body.types).toContainEqual({ record_type: "image/jpeg", count: 2 });
    expect(body.types).toContainEqual({ record_type: "image/png", count: 1 });
    // No page was materialized to produce the histogram.
    expect(dbSome.calls(RECORDS_SELECT)).toHaveLength(0);
    // The grant is inside the aggregate's own predicate.
    expect(dbSome.calls(RECORDS_TYPE_COUNTS)[0]!.values).toContain("image/jpeg");
  });

  it("403s a record registration for a read-only type before touching S3", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "document/pdf", access: "read" }]));
    const res = await handler(
      signedEvent({
        appId: "gp6",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "document/pdf",
          contentType: "application/pdf",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe("record registration", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" as const }];

  it("409s when no blob exists at the content-addressed key", async () => {
    setDbFactory(fakeDsqlWithGrants(grants));
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
    const res = await handler(
      signedEvent({
        appId: "reg1",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(409);
  });

  it("201s and persists when the blob exists", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "reg2",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          fileName: "cat.jpg",
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(201);
    const { record } = bodyOf(res) as { record: Record<string, unknown> };
    expect(record).toMatchObject({
      type: "image/jpeg",
      category: "image",
      content_hash: VALID_HASH,
      object_storage_key: dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH),
      original_filename: "cat.jpg",
      version: 1,
    });
    expect(s3Mock.commandCalls(HeadObjectCommand)[0]!.args[0].input.Key).toBe(
      dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH),
    );
    const inserts = db.calls(RECORDS_INSERT);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values).toContain(VALID_HASH);
  });

  // ---- Inline metadata at create ----
  //
  // The field closes the window in which a record is visible to a sync scan
  // without its metadata. What is tested here is that it does not, in closing
  // it, widen who may write derived columns: the same `metadataWrite` grant and
  // the same per-category column list gate both doors.
  it("writes metadata supplied on create, in the same OCC unit as the record", async () => {
    const db = fakeDsqlWithGrants(grants)
      .on(RECORDS_INSERT, writtenRecord)
      .on(/insert into "common_data"\."record_image_metadata"/, []);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "photos",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          metadata: { width: 4032, height: 3024 },
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(201);
    const writes = db.calls(/insert into "common_data"\."record_image_metadata"/);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.values).toContain(4032);
  });

  it("adds a deleted file under a later time than a deletion from a clock that runs ahead", async () => {
    // Another copy of the function took the deletion in, so this one's clock
    // has not heard of the device. The upload's one lookup finds the deletion.
    const at = serializeHLC({ wallTime: Date.now() + 3_600_000, counter: 0, nodeId: "phone" });
    const deleted = recordRow({
      id: "gone1",
      type: "image/jpeg",
      updated_at: at,
      deleted_at: at,
      version: 2,
    });
    const db = fakeDsqlWithGrants(grants, [], [deleted]).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "photos",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );
    expect(res.statusCode, res.body).toBe(201);
    const written = insertedRow(db.calls(RECORDS_INSERT)[0]!);
    expect(String(written["created_at"]) > at).toBe(true);
    expect(String(written["updated_at"]) > at).toBe(true);
    expect(db.calls(/from "common_data"\."records" where "content_hash" =/)).toHaveLength(1);
  });

  it("registers the file again when its record is deleted during the upload", async () => {
    // The duplicate is found live, and its deletion lands before the reported
    // fidelity is written. The upload then counts as one after the deletion.
    const live = recordRow({ id: "dup1", type: "image/jpeg", fidelity: null });
    const at = serializeHLC({ wallTime: Date.now() + 3_600_000, counter: 0, nodeId: "phone" });
    const db = fakeDsqlWithGrants(grants, [], [live])
      .on(/from "common_data"\."records" where "id" =/, [
        { ...live, updated_at: at, deleted_at: at },
      ])
      .on(RECORDS_INSERT, (q) => (q.values[0] === "dup1" ? [] : writtenRecord(q)))
      .otherwise(/from "common_data"\."records"/, []);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "photos",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          fidelity: 4000,
        },
      }),
      context,
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(JSON.parse(res.body).record).toMatchObject({ fidelity: 4000 });
    // The refused write, then the new record, later than the deletion.
    const writes = db.calls(RECORDS_INSERT);
    expect(writes).toHaveLength(2);
    expect(String(insertedRow(writes[1]!)["created_at"]) > at).toBe(true);
  });

  it("refuses inline metadata from an app that may not write the category", async () => {
    // Read-only on images, so it may register nothing at all here — the point
    // is that a caller reaching this route with a metadata body meets the same
    // category gate the metadata route applies.
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "nometa",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          metadata: { width: 1 },
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it("rejects inline metadata columns the category does not declare", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "photos",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          metadata: { width: 4032, bogus_column: 1 },
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/bogus_column/);
    // Checked before anything is written, so a rejected payload leaves no
    // record behind for the caller's retry to dedup against.
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it('rejects inline metadata on "other", which has no metadata table', async () => {
    const db = fakeDsqlWithGrants();
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "other/other",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          metadata: { anything: 1 },
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/no metadata table/);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it("writes labels supplied on create, without a second request", async () => {
    // The record and its labels share a request but not a transaction.
    const db = fakeDsqlWithGrants(grants)
      .on(RECORDS_INSERT, writtenRecord)
      .on(/from "platform"\."app_label_keys"/, [
        { app_id: "photos", key: "thumbnail", description: "d" },
      ])
      // The record-type lookup every label write makes — the read the
      // single-statement upsert hides, and the dominant cost of a bulk job.
      .on(/from "common_data"\."records" where "id" in/, (q) => [
        recordRow({ id: String(q.values[0]), type: "image/jpeg" }),
      ])
      // The second read the write path makes: this app's stored values for the
      // batch's records, so the per-key value cap counts rows already there
      // rather than only the ones in the batch. A brand-new record has none.
      .on(/from "common_data"\."record_labels" where "record_id" in/, [])
      .on(/insert into "common_data"\."record_labels"/, []);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "photos",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          labels: [{ key: "thumbnail" }],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(201);
    const labelInsert = db.calls(/insert into "common_data"\."record_labels"/)[0];
    expect(labelInsert, "no label was written").toBeTruthy();
    expect(labelInsert!.values).toContain("thumbnail");
    // The namespace comes from the authenticated subject, not the body.
    expect(labelInsert!.values).toContain("photos");
  });

  // The label-squatting test that used to sit here is deleted, not ported. It
  // asserted that "notes" gets a 400 for minting a "photos/…" label — a check
  // that only existed because the namespace was a string prefix the client
  // supplied. In `common_data.record_labels` the namespace is an `app_id` column
  // the server sets from the authenticated subject, so there is no request
  // that can express the attack. Nothing to test.

  // Item 20. Registration dedups on the uniqueness key,
  // `(parent_id, original_filename, content_hash)` — the columns the DSQL index
  // names and the columns the record's id is hashed from. The three say one
  // thing, and a registration check saying anything else is how they drift.
  //
  // This check once read `(parent_id, content_hash)` and justified itself as
  // "one object key, one record", so the reaper would need no refcount. That
  // invariant does not exist: an object key names bytes and nothing else, so
  // two copies of one file under two names share an object whatever this check
  // does. See `~/projects/starkeep/sync-duplicate-derivation-wedge-2026-08-29.md`.
  it("dedups a byte-identical top-level record, not just a derived child", async () => {
    const db = fakeDsqlWithGrants(
      grants,
      [],
      [recordRow({ id: "already-here", type: "image/jpeg", content_hash: VALID_HASH })],
    );
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "reg9",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );
    // Idempotent, not an error: the second arrival is a retry or a re-import,
    // neither of which is a mistake the caller can act on.
    expect(res.statusCode).toBe(200);
    expect((bodyOf(res)["record"] as { id: string }).id).toBe("already-here");
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  // The parent edge is part of what a record *is*: the same bytes may
  // legitimately be both a standalone photo and a rendition of something else.
  // Those are different records that happen to share storage, and collapsing
  // them would make one disappear.
  it("does not collapse a top-level record into a child with the same bytes", async () => {
    const db = fakeDsqlWithGrants(grants, [], []);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    await handler(
      signedEvent({
        appId: "reg10",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );
    // The dedup lookup is scoped by parent — a top-level registration asks for
    // parent_id IS NULL rather than matching any record with these bytes.
    const dedupCall = db.calls(/from "common_data"\."records" where "content_hash" =/)[0]!;
    expect(dedupCall.text).toContain('"parent_id" is null');
  });

  it("dedups a byte-identical derived child of the same parent", async () => {
    const db = fakeDsqlWithGrants(
      grants,
      [],
      [
        recordRow({
          id: "existing-thumb",
          type: "image/jpeg",
          content_hash: VALID_HASH,
          parent_id: "parent-1",
        }),
      ],
    );
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "reg3",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          parentId: "parent-1",
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200); // existing record, not 201
    const { record } = bodyOf(res) as { record: Record<string, unknown> };
    expect(record["id"]).toBe("existing-thumb");
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  // Copies are a real thing: the same bytes stored twice under two names are
  // two records the user asked for, and the uniqueness key keeps them apart. A
  // check that ignored the filename would answer the second registration with
  // the first copy's record and call it a duplicate — the wrong record, under a
  // name the caller never used.
  //
  // Asserted on the lookup rather than on the response, because the fake
  // answers the dedup route with whatever rows the test handed it and does not
  // evaluate predicates. What the query *asks for* is the only thing it can
  // prove, and it is the thing that changed.
  it("asks for the filename too, so two copies under different names stay apart", async () => {
    const db = fakeDsqlWithGrants(grants, [], []).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "reg11",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          fileName: "sunset-copy.jpg",
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(201);

    const dedupCall = db.calls(/from "common_data"\."records" where "content_hash" =/)[0]!;
    expect(dedupCall.text).toContain('"original_filename" =');
    expect(dedupCall.values).toContain("sunset-copy.jpg");
  });

  // The same rule one level down, and the one the ladder depends on: two rungs
  // of one original are different renditions under different names, even in the
  // case where they encode to identical bytes.
  it("keeps parent and filename in the same lookup for a derived child", async () => {
    const db = fakeDsqlWithGrants(grants, [], []).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    await handler(
      signedEvent({
        appId: "reg12",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          parentId: "parent-1",
          fileName: "image-thumb_sunset.jpg",
        },
      }),
      context,
    );

    // All three columns of the uniqueness key, in one query.
    const dedupCall = db.calls(/from "common_data"\."records" where "content_hash" =/)[0]!;
    expect(dedupCall.text).toContain('"parent_id" =');
    expect(dedupCall.text).toContain('"original_filename" =');
    expect(dedupCall.values).toEqual(
      expect.arrayContaining([VALID_HASH, "parent-1", "image-thumb_sunset.jpg"]),
    );
  });

  // A missing filename is matched as a value rather than skipped, the way both
  // indexes read one — SQLite through COALESCE, DSQL through NULLS NOT
  // DISTINCT. Skipping it would make a nameless registration dedup against any
  // record holding those bytes under any name.
  it("asks for a null filename rather than dropping the predicate", async () => {
    const db = fakeDsqlWithGrants(grants, [], []).on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    await handler(
      signedEvent({
        appId: "reg13",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
        },
      }),
      context,
    );

    const dedupCall = db.calls(/from "common_data"\."records" where "content_hash" =/)[0]!;
    expect(dedupCall.text).toContain('"original_filename" is null');
  });

  it("dedups a rendition arriving twice under its own name", async () => {
    // The convergent case the key exists for: two derivations of one rung
    // agree on the parent, the name and the bytes, so the second is the first
    // arriving again.
    const db = fakeDsqlWithGrants(
      grants,
      [],
      [
        recordRow({
          id: "existing-rung",
          type: "image/jpeg",
          content_hash: VALID_HASH,
          parent_id: "parent-1",
          original_filename: "image-thumb_sunset.jpg",
        }),
      ],
    );
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "reg14",
        method: "POST",
        subPath: "/data/records",
        body: {
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash: VALID_HASH,
          sizeBytes: 3,
          parentId: "parent-1",
          fileName: "image-thumb_sunset.jpg",
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect((bodyOf(res)["record"] as { id: string }).id).toBe("existing-rung");
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });
});

const IMAGE_META_SELECT = /from "common_data"\."record_image_metadata" where "record_id" in/i;

describe("list metadata enrichment (?include=metadata)", () => {
  it("embeds each record's per-category metadata in one batched read", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
      .on(RECORDS_SELECT, [
        recordRow({ id: "rec-1", type: "image/jpeg" }),
        recordRow({ id: "rec-2", type: "image/jpeg" }),
      ])
      .on(IMAGE_META_SELECT, [{ record_id: "rec-1", width: 600, height: 800, orientation: null }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "m1",
        method: "GET",
        subPath: "/data/records",
        query: { include: "metadata" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    // rec-1 gets its dimensions; rec-2 has no metadata row → null, not omitted.
    expect(body.records[0]!.metadata).toMatchObject({ recordId: "rec-1", width: 600, height: 800 });
    expect(body.records[1]!.metadata).toBeNull();
    // One batched metadata read for the whole page (not one per record).
    expect(db.calls(IMAGE_META_SELECT)).toHaveLength(1);
    expect(db.calls(IMAGE_META_SELECT)[0]!.values).toEqual(["rec-1", "rec-2", TEST_USER_ID]);
  });

  it("omits metadata and issues no metadata query by default", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "m2", method: "GET", subPath: "/data/records" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    expect(body.records[0]).not.toHaveProperty("metadata");
    expect(db.calls(IMAGE_META_SELECT)).toHaveLength(0);
  });
});

describe("metadata routes", () => {
  // Each of these stubs the record read, because the route derives the category
  // from the record's own type and therefore resolves it before any check can
  // run. See the route's header for why the body's `typeId` decides nothing.
  it("403s a metadata write to a category outside the writable set", async () => {
    setDbFactory(
      fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(
        /from "common_data"\."records" where "id" =/,
        [recordRow({ id: "r1", type: "image/jpeg" })],
      ),
    );
    const res = await handler(
      signedEvent({
        appId: "md1",
        method: "POST",
        subPath: "/data/records/r1/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  it("400s unknown metadata columns against the category schema", async () => {
    setDbFactory(
      fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
        /from "common_data"\."records" where "id" =/,
        [recordRow({ id: "r1", type: "image/jpeg" })],
      ),
    );
    const res = await handler(
      signedEvent({
        appId: "md2",
        method: "POST",
        subPath: "/data/records/r1/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100, bogus_column: 1 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/bogus_column/);
  });

  it("writes valid metadata into the derived category's table", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "r1", type: "image/jpeg", version: 3 }),
      ])
      .on(/insert into "common_data"\."records"/, writtenRecord);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "md3",
        method: "POST",
        subPath: "/data/records/r1/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100, height: 50 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const writes = db.calls(/insert into "common_data"\."record_image_metadata"/);
    expect(writes).toHaveLength(1);
    // `record_type` rides the row after `record_id`, taken from the record read
    // out of storage rather than from the body's `typeId` — it is the grant
    // discriminant every read of this row gates on, so a caller-supplied value
    // would let the caller decide who may read it.
    // `deleted_at` follows it, always null: writing metadata asserts the row is
    // live, so an app re-reporting after a restore lifts the tombstone.
    // The owner rides last: the scoped compiler stamps every insert.
    expect(writes[0]!.values).toEqual(["r1", "image/jpeg", null, 100, 50, TEST_USER_ID]);
  });

  it("takes record_type from the record, not from the caller's typeId", async () => {
    const db = fakeDsqlWithGrants([
      // No `metadata_write`: the cloud selects only `type_id` and `access` and
      // gates a metadata write by writable category — see `loadAccessGrants`.
      { type_id: "image/jpeg", access: "readwrite" },
      { type_id: "image/png", access: "readwrite" },
    ])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "r2", type: "image/png" }),
      ])
      .on(/insert into "common_data"\."records"/, writtenRecord);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "md7",
        method: "POST",
        subPath: "/data/records/r2/metadata",
        // The caller names jpeg; the record is a png.
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(db.calls(/insert into "common_data"\."record_image_metadata"/)[0]!.values).toEqual([
      "r2",
      "image/png",
      null,
      100,
      TEST_USER_ID,
    ]);
  });

  it("moves the record's clock on a metadata write, without touching version", async () => {
    const before = recordRow({ id: "r1", type: "image/jpeg", version: 3 });
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(/from "common_data"\."records" where "id" =/, [before])
      .on(/insert into "common_data"\."records"/, writtenRecord);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "md3b",
        method: "POST",
        subPath: "/data/records/r1/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);

    // The bump is the only thing that makes a metadata write visible to sync:
    // metadata rides the record row, and the outbound scan is a delta scan over
    // `updated_at`. Without this the write is invisible to every peer forever.
    const puts = db.calls(/insert into "common_data"\."records"/);
    expect(puts).toHaveLength(1);
    const values = puts[0]!.values as unknown[];
    const updatedAt = values[3] as string;
    expect(typeof updatedAt).toBe("string");
    expect(updatedAt > (before["updated_at"] as string)).toBe(true);
    // `version` counts revisions of the record. A derived fact arriving is not
    // one, so it must stay where it was.
    expect(values).toContain(3);
  });

  it('400s metadata writes to "other" even for all-access Drive', async () => {
    setDbFactory(
      fakeDsqlWithGrants().on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "r1", type: "other/other" }),
      ]),
    );
    const res = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/data/records/r1/metadata",
        // The body names `other` and so does the record. What decides is the
        // record; the agreement here only keeps the case about the guard.
        body: { typeId: "other", metadata: { anything: 1 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/no metadata table/);
  });

  // The grant half of the caller-supplied-typeId defect. An app holding
  // `image` and not `video` used to reach the video metadata table by naming
  // its own category, writing every column the two share.
  it("403s a write whose grant covers the body's category but not the record's", async () => {
    setDbFactory(
      fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
        /from "common_data"\."records" where "id" =/,
        [recordRow({ id: "rv", type: "video/mp4" })],
      ),
    );
    const res = await handler(
      signedEvent({
        appId: "md-cross",
        method: "POST",
        subPath: "/data/records/rv/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100, height: 50 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  // The honest-mismatch half: an image-only column against a video record is a
  // 400 about the column, not a 500 out of the database.
  it("400s an image-only column against a video record", async () => {
    setDbFactory(
      fakeDsqlWithGrants([
        { type_id: "image/jpeg", access: "readwrite" },
        { type_id: "video/mp4", access: "readwrite" },
      ]).on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "rv2", type: "video/mp4" }),
      ]),
    );
    const res = await handler(
      signedEvent({
        appId: "md-cross2",
        method: "POST",
        subPath: "/data/records/rv2/metadata",
        body: { typeId: "image", metadata: { exif_present: true } },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/exif_present/);
  });

  it("404s a metadata write against a record that does not exist", async () => {
    setDbFactory(
      fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
        /from "common_data"\."records" where "id" =/,
        [],
      ),
    );
    const res = await handler(
      signedEvent({
        appId: "md-missing",
        method: "POST",
        subPath: "/data/records/nope/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 1 } },
      }),
      context,
    );
    expect(res.statusCode).toBe(404);
  });

  it("reads metadata for a readable record and null for other", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
      .on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "r9", type: "image/jpeg" }),
      ])
      .on(/from "common_data"\."record_image_metadata" where "record_id"/, [
        { record_id: "r9", width: 640 },
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "md4", method: "GET", subPath: "/data/records/r9/metadata/image" }),
      context,
    );
    expect(bodyOf(res)["metadata"]).toMatchObject({ recordId: "r9", width: 640 });

    const dbOther = fakeDsqlWithGrants().on(/from "common_data"\."records" where "id" =/, [
      recordRow({ id: "r9", type: "other/other" }),
    ]);
    setDbFactory(dbOther);
    const resOther = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "GET",
        subPath: "/data/records/r9/metadata/other",
      }),
      context,
    );
    expect(bodyOf(resOther)).toEqual({ metadata: null });
  });

  // The path's typeId is caller-supplied, so deriving the category from it and
  // checking the *category* grant let any grant in a category read every
  // record in that category. Photos declares 17 of the 19 image types and so
  // reached the metadata of the two it declined.
  it("403s metadata for a record whose own type the caller cannot read", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
      .on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "r10", type: "image/svg" }),
      ])
      .on(/from "common_data"\."record_image_metadata" where "record_id"/, [
        { record_id: "r10", width: 640 },
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "md5", method: "GET", subPath: "/data/records/r10/metadata/image" }),
      context,
    );
    expect(res.statusCode).toBe(403);
    // Refused before the metadata table was touched.
    expect(db.calls(/from "common_data"\."record_image_metadata" where "record_id"/)).toHaveLength(
      0,
    );
  });

  it("404s metadata for a record that does not exist", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(
      /from "common_data"\."records" where "id" =/,
      [],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "md6", method: "GET", subPath: "/data/records/nope/metadata/image" }),
      context,
    );
    expect(res.statusCode).toBe(404);
  });
});

describe("per-record routes honor read/write grants", () => {
  it("403s file-url for a record whose type the caller cannot read", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
      /from "common_data"\."records" where "id" =/,
      [recordRow({ id: "v1", type: "audio/mp3" })],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "pr1", method: "GET", subPath: "/data/records/v1/file-url" }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  it("DELETE tombstones a writable record and 403s otherwise", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }])
      .on(CHILDREN_OF, [])
      .on(/from "common_data"\."records" where "id" =/, [
        recordRow({ id: "d1", type: "image/jpeg" }),
      ])
      .on(/from "common_data"\."record_labels" where "record_id" in/, [])
      .on(RECORDS_INSERT, writtenRecord);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "pr2", method: "DELETE", subPath: "/data/records/d1" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ deleted: true, ids: ["d1"] });
    expect(db.calls(RECORDS_INSERT).map(insertedRow)).toEqual([
      expect.objectContaining({ id: "d1", deleted_at: expect.any(String) }),
    ]);

    const dbRo = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(
      /from "common_data"\."records" where "id" =/,
      [recordRow({ id: "d2", type: "image/jpeg" })],
    );
    setDbFactory(dbRo);
    const resRo = await handler(
      signedEvent({ appId: "pr3", method: "DELETE", subPath: "/data/records/d2" }),
      context,
    );
    expect(resRo.statusCode).toBe(403);
    expect(dbRo.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  // The Trash restore, as on local-data-server: the same route takes a delete
  // back on either surface. Archived bytes thaw through `/thaw-archive`.
  describe("POST /data/records/:id/restore takes a delete back", () => {
    function deletedRow(id: string, type = "image/jpeg") {
      const row = recordRow({ id, type });
      return { ...row, deleted_at: row["updated_at"] };
    }

    it("lifts a deleted record's tombstone and answers its ids", async () => {
      const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }])
        .on(/from "common_data"\."records" where "id" =/, [deletedRow("t1")])
        .on(/from "common_data"\."record_labels" where "record_id" in/, [])
        .on(/where "parent_id" = \$1 and "deleted_at" is not null/, [])
        .on(RECORDS_INSERT, writtenRecord);
      setDbFactory(db);
      const res = await handler(
        signedEvent({ appId: "tr1", method: "POST", subPath: "/data/records/t1/restore" }),
        context,
      );
      expect(res.statusCode, JSON.stringify(bodyOf(res))).toBe(200);
      expect(bodyOf(res)).toEqual({ restored: true, ids: ["t1"] });
      // The record comes back through the adapter's upsert, `deleted_at` ($6) cleared.
      const lift = db.calls(RECORDS_INSERT);
      expect(lift).toHaveLength(1);
      expect(lift[0]!.values[0]).toBe("t1");
      expect(lift[0]!.values[5]).toBeNull();
    });

    it("answers 409 NotDeleted for a live record", async () => {
      const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
        /from "common_data"\."records" where "id" =/,
        [recordRow({ id: "t2", type: "image/jpeg" })],
      );
      setDbFactory(db);
      const res = await handler(
        signedEvent({ appId: "tr2", method: "POST", subPath: "/data/records/t2/restore" }),
        context,
      );
      expect(res.statusCode).toBe(409);
      expect(bodyOf(res)["error"]).toBe("NotDeleted");
    });

    it("404s a type the caller cannot read and 403s one it can only read", async () => {
      const unreadable = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
        /from "common_data"\."records" where "id" =/,
        [deletedRow("t3", "audio/mp3")],
      );
      setDbFactory(unreadable);
      const hidden = await handler(
        signedEvent({ appId: "tr3", method: "POST", subPath: "/data/records/t3/restore" }),
        context,
      );
      expect(hidden.statusCode).toBe(404);

      const readOnly = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(
        /from "common_data"\."records" where "id" =/,
        [deletedRow("t4")],
      );
      setDbFactory(readOnly);
      const refused = await handler(
        signedEvent({ appId: "tr4", method: "POST", subPath: "/data/records/t4/restore" }),
        context,
      );
      expect(refused.statusCode).toBe(403);
      expect(readOnly.calls(RECORDS_INSERT)).toHaveLength(0);
    });
  });

  it("chokepoint catches a route/data mismatch: readable type, foreign-category key", async () => {
    // The record's TYPE is readable (image/jpeg), so the route-level canRead
    // check passes — but its object key points at a category the caller cannot
    // read (audio). The pre-sign revalidation chokepoint re-checks the KEY, so
    // the single file-url route 403s instead of signing a foreign-category URL.
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(
      /from "common_data"\."records" where "id" =/,
      [
        recordRow({
          id: "mm1",
          type: "image/jpeg",
          object_storage_key: `common-data/test-user/audio/ab/${"a".repeat(64)}`,
        }),
      ],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "mm", method: "GET", subPath: "/data/records/mm1/file-url" }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  it("chokepoint omits a route/data mismatch from the batch route", async () => {
    // Same mismatch through the batch route: the foreign-category record is
    // silently omitted (batch semantics) rather than signed.
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(RECORDS_SELECT, [
      recordRow({ id: "ok1", type: "image/jpeg" }),
      recordRow({
        id: "bad1",
        type: "image/jpeg",
        object_storage_key: `common-data/test-user/audio/ab/${"a".repeat(64)}`,
      }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "mmb",
        method: "POST",
        subPath: "/data/records/file-urls",
        body: { ids: ["ok1", "bad1"] },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { urls: Record<string, unknown> };
    expect(Object.keys(body.urls)).toEqual(["ok1"]);
  });
});

describe("file link lifetimes (SHARED-443)", () => {
  const grants = [{ type_id: "image/jpeg", access: "read" as const }];
  const SIX_HOURS = 6 * 60 * 60;
  const TWO_DAYS = 2 * 24 * 60 * 60;

  /** The expiry, in Unix seconds, that a CloudFront canned-policy URL carries. */
  const expiresOf = (url: string) => Number(new URL(url).searchParams.get("Expires"));
  /**
   * The URL expires six hours after it was signed. The lower bound keeps a
   * URL with no expiry, which reads as 0, from passing.
   */
  const withinSixHours = (url: string) => {
    const now = Date.now() / 1000;
    expect(expiresOf(url)).toBeLessThanOrEqual(Math.ceil(now) + SIX_HOURS);
    expect(expiresOf(url)).toBeGreaterThan(now + SIX_HOURS - 60);
  };

  it("clamps a single file URL asked for two days to six hours (SHARED-443)", async () => {
    setDbFactory(
      fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [recordRow({ id: "l1", type: "image/jpeg" })]),
    );
    const res = await handler(
      signedEvent({
        appId: "lt1",
        method: "GET",
        subPath: "/data/records/l1/file-url",
        query: { expiresIn: String(TWO_DAYS) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { url: string; expiresIn: number };
    expect(body.expiresIn).toBe(SIX_HOURS);
    withinSixHours(body.url);
  });

  it("clamps a batch of file URLs asked for two days to six hours (SHARED-443)", async () => {
    setDbFactory(
      fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
        recordRow({ id: "l2", type: "image/jpeg" }),
        recordRow({ id: "l3", type: "image/jpeg" }),
      ]),
    );
    const res = await handler(
      signedEvent({
        appId: "lt2",
        method: "POST",
        subPath: "/data/records/file-urls",
        body: { ids: ["l2", "l3"], expiresIn: TWO_DAYS },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { urls: Record<string, { url: string }>; expiresIn: number };
    expect(body.expiresIn).toBe(SIX_HOURS);
    expect(Object.keys(body.urls).sort()).toEqual(["l2", "l3"]);
    for (const { url } of Object.values(body.urls)) withinSixHours(url);
  });

  it("gives an hour to a single file URL that names no lifetime or no number", async () => {
    for (const query of [undefined, { expiresIn: "abc" }]) {
      setDbFactory(
        fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
          recordRow({ id: "l4", type: "image/jpeg" }),
        ]),
      );
      const res = await handler(
        signedEvent({
          appId: "lt3",
          method: "GET",
          subPath: "/data/records/l4/file-url",
          ...(query ? { query } : {}),
        }),
        context,
      );
      expect((bodyOf(res) as { expiresIn: number }).expiresIn, JSON.stringify(query)).toBe(3600);
    }
  });
});

describe("batch file-urls route", () => {
  const grants = [{ type_id: "image/jpeg", access: "read" as const }];

  it("presigns readable records in one query, omitting unreadable/deleted/file-less/unknown ids", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "b1", type: "image/jpeg", mime_type: "image/jpeg", size_bytes: 42 }),
      recordRow({ id: "b2", type: "audio/mp3" }),
      recordRow({ id: "b3", type: "image/jpeg", object_storage_key: null }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "bu1",
        method: "POST",
        subPath: "/data/records/file-urls",
        body: { ids: ["b1", "b2", "b3", "b-missing"] },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as {
      urls: Record<string, { url: string; mimeType?: string; sizeBytes?: number }>;
      expiresIn: number;
    };
    // Only the readable record with an attached file gets a URL; the audio
    // record (no grant), the key-less record, and the unknown id are omitted.
    expect(Object.keys(body.urls)).toEqual(["b1"]);
    // Common-data blobs are now CloudFront-signed (edge domain + signature params),
    // not S3 presigned.
    expect(body.urls["b1"]!.url).toContain(CF_DOMAIN);
    expect(body.urls["b1"]!.url).toContain("Signature=");
    expect(body.urls["b1"]!.url).toContain(`Key-Pair-Id=${CF_KEY_PAIR_ID}`);
    expect(body.urls["b1"]).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 42 });
    // Flat expiry — CloudFront signatures don't die with the STS session, so
    // the common-data path no longer clamps to it.
    expect(body.expiresIn).toBe(3600);
    // The whole batch is one records query, not one per id.
    expect(db.calls(RECORDS_SELECT)).toHaveLength(1);
    // The IN filter carries the deduplicated ids.
    expect(db.calls(RECORDS_SELECT)[0]!.values).toEqual(
      expect.arrayContaining(["b1", "b2", "b3", "b-missing"]),
    );
  });

  it("deduplicates repeated ids before querying", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "b1", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "bu2",
        method: "POST",
        subPath: "/data/records/file-urls",
        body: { ids: ["b1", "b1", "b1"] },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const values = db.calls(RECORDS_SELECT)[0]!.values;
    expect(values.filter((v) => v === "b1")).toHaveLength(1);
  });

  it("400s on a missing, empty, non-string, or oversized ids array without querying", async () => {
    const cases: unknown[] = [
      {},
      { ids: [] },
      { ids: "b1" },
      { ids: [1, 2] },
      { ids: Array.from({ length: 501 }, (_, i) => `id-${i}`) },
    ];
    for (const body of cases) {
      const db = fakeDsqlWithGrants(grants);
      setDbFactory(db);
      const res = await handler(
        signedEvent({ appId: "bu3", method: "POST", subPath: "/data/records/file-urls", body }),
        context,
      );
      expect(res.statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(db.calls(RECORDS_SELECT)).toHaveLength(0);
    }
  });
});

describe("OCC retry on record read-modify-write", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" as const }];
  const RECORD_BY_ID = /from "common_data"\."records" where "id" =/;

  function occConflict(): Error {
    return Object.assign(new Error("change conflicts with another transaction"), {
      code: "OC001",
    });
  }

  // The metadata write bumps the record's clock in a read-modify-write: it
  // writes the whole row it read back with a new `updated_at`. A retry that
  // replayed the first read would write back the stale row and undo whatever
  // the concurrent writer committed in between.
  it("metadata write retries with the row a concurrent writer committed", async () => {
    let committedVersion = 1;
    let insertAttempts = 0;
    const db = fakeDsqlWithGrants(grants)
      .on(RECORD_BY_ID, () => [
        recordRow({ id: "rmw1", type: "image/jpeg", version: committedVersion }),
      ])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(RECORDS_INSERT, (q) => {
        insertAttempts++;
        if (insertAttempts === 1) {
          committedVersion = 2; // a concurrent writer wins the race
          throw occConflict();
        }
        return writtenRecord(q);
      });
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "rmw",
        method: "POST",
        subPath: "/data/records/rmw1/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );

    expect(res.statusCode, res.body).toBe(200);
    const writes = db.calls(RECORDS_INSERT).map(insertedRow);
    expect(writes).toHaveLength(2);
    // The retry carries the concurrent writer's version, not the stale 1. The
    // metadata write itself never bumps `version`.
    expect(writes[0]!["version"]).toBe(1);
    expect(writes[1]!["version"]).toBe(2);
  });

  it("metadata write retries into a record deleted meanwhile and writes nothing back", async () => {
    let deletedAt: string | null = null;
    const db = fakeDsqlWithGrants(grants)
      .on(RECORD_BY_ID, () => [
        recordRow({ id: "rmw4", type: "image/jpeg", deleted_at: deletedAt }),
      ])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(RECORDS_INSERT, () => {
        // A concurrent delete commits between the two attempts.
        deletedAt = serializeHLC({ wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "other" });
        throw occConflict();
      });
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "rmw",
        method: "POST",
        subPath: "/data/records/rmw4/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );

    expect(res.statusCode, res.body).toBe(200);
    // One failed attempt and no second one: a replay of the first read would
    // have written the live row back over the tombstone.
    expect(db.calls(RECORDS_INSERT)).toHaveLength(1);
  });

  it("leaves a record deleted between the metadata write's read and its write", async () => {
    // The deletion commits before the write's own transaction begins, so the
    // database reports no conflict. Only the write's condition can notice it.
    const read = recordRow({ id: "rmw5", type: "image/jpeg", version: 1 });
    let stored = read;
    const db = fakeDsqlWithGrants(grants)
      .on(RECORD_BY_ID, () => [stored])
      .on(/insert into "common_data"\."record_image_metadata"/, () => {
        const at = serializeHLC({ wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "other" });
        stored = { ...read, updated_at: at, deleted_at: at };
        return [];
      })
      .on(RECORDS_INSERT, (q) => (q.values.includes(stored["updated_at"]) ? [{ id: "rmw5" }] : []));
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "rmw",
        method: "POST",
        subPath: "/data/records/rmw5/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );

    expect(res.statusCode, res.body).toBe(200);
    const writes = db.calls(RECORDS_INSERT);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.text).toMatch(/where "common_data"\."records"\."updated_at" = \$\d+/);
    expect(writes[0]!.values).toContain(read["updated_at"]);
  });

  it("maps a non-OCC write failure to 500 without retrying", async () => {
    let insertAttempts = 0;
    const db = fakeDsqlWithGrants(grants)
      .on(RECORD_BY_ID, [recordRow({ id: "rmw2", type: "image/jpeg", version: 1 })])
      .on(/insert into "common_data"\."record_image_metadata"/, [])
      .on(RECORDS_INSERT, () => {
        insertAttempts++;
        throw Object.assign(new Error("relation missing"), { code: "42P01" });
      });
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "rmw",
        method: "POST",
        subPath: "/data/records/rmw2/metadata",
        body: { typeId: "image/jpeg", metadata: { width: 100 } },
      }),
      context,
    );

    expect(res.statusCode).toBe(500);
    expect(insertAttempts).toBe(1); // no retry on a non-OCC error
  });

  it("answers no PUT on a record: a rename would break its content-addressed id", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORD_BY_ID, [
      recordRow({ id: "rmw3", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "rmw",
        method: "PUT",
        subPath: "/data/records/rmw3",
        body: { originalFilename: "renamed.jpg" },
      }),
      context,
    );
    expect(res.statusCode).toBe(404);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });
});

describe("sync exchange channel split", () => {
  const hlc = { wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "peer" };
  const incomingRecord = {
    id: "sync-rec-1",
    kind: "data",
    type: "image/jpeg",
    originAppId: "photos",
    createdAt: hlc,
    updatedAt: hlc,
    deletedAt: null,
    version: 1,
    contentHash: VALID_HASH,
    objectStorageKey: dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH),
    mimeType: "image/jpeg",
    sizeBytes: 3,
    originalFilename: null,
    parentId: null,
    label: null,
  };

  it("refuses a pushed record whose key is under another user's segment, and applies nothing", async () => {
    const db = fakeDsqlWithGrants();
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/sync/exchange",
        body: {
          watermarks: {},
          records: [
            {
              ...incomingRecord,
              objectStorageKey: dataRecordObjectKey("someone-else", "image/jpeg", VALID_HASH),
            },
          ],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
  });

  it("the Drive channel applies incoming common records", async () => {
    const db = fakeDsqlWithGrants()
      .on(/from "common_data"\."records" where "id" =/, [])
      .on(RECORDS_INSERT, writtenRecord)
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, [
        // Post-apply per-node coverage the responder reports back.
        { node_id: "peer", max_updated_at: serializeHLC(hlc) },
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: {}, records: [incomingRecord] },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const inserts = db.calls(RECORDS_INSERT);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values).toContain("sync-rec-1");
    // responderWatermarks serializes through ok() so the requester can
    // replace its peerWatermarks from the response.
    expect(bodyOf(res)).toMatchObject({
      records: [],
      hasMore: false,
      responderWatermarks: { peer: hlc },
    });
  });

  it("a wiped cloud reports empty responder watermarks and accepts the re-ship next round", async () => {
    // Round 1 against an empty (redeployed) store: nothing to ship back and
    // — the fix under test — coverage is reported as empty so the requester
    // drops its stale peerWatermarks.
    const emptyDb = fakeDsqlWithGrants().on(RECORDS_SELECT, []).on(RECORDS_NODE_WATERMARKS, []);
    setDbFactory(emptyDb);
    const res1 = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: { peer: hlc } }, // stale-high advertisement
      }),
      context,
    );
    expect(res1.statusCode).toBe(200);
    expect(bodyOf(res1)).toMatchObject({ responderWatermarks: {} });

    // Round 2: the requester re-ships; the store accepts and now covers it.
    const db = fakeDsqlWithGrants()
      .on(/from "common_data"\."records" where "id" =/, [])
      .on(RECORDS_INSERT, writtenRecord)
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, [{ node_id: "peer", max_updated_at: serializeHLC(hlc) }]);
    setDbFactory(db);
    const res2 = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: {}, records: [incomingRecord] },
      }),
      context,
    );
    expect(res2.statusCode).toBe(200);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(1);
    expect(bodyOf(res2)).toMatchObject({
      responderWatermarks: { peer: hlc },
    });
  });

  it("a per-app channel drops common records and never scans common_data.records", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]).on(
      /from "platform"\."app_syncable_namespaces"/,
      [],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "chsplit1",
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: {}, records: [incomingRecord] },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toMatchObject({ records: [], appSyncableRows: [] });
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
    expect(db.calls(/from "common_data"\."records" where "id" =/)).toHaveLength(0);
    expect(db.calls(RECORDS_SELECT)).toHaveLength(0);
  });
});

describe("namesCommonDataBlob", () => {
  const blob = dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH);
  const own = `apps/notes/${TEST_USER_ID}/syncable/media/a.mp3`;
  const table = "_starkeep_sync_records";

  it.each([
    ["the row's ID", { table, row: { id: blob, object_storage_key: own } }],
    ["the row's key", { table, row: { id: own, object_storage_key: blob } }],
    ["the condition", { table, where: { id: blob } }],
  ])("finds a blob of common data in %s", (_place, entry) => {
    expect(namesCommonDataBlob([entry])).toBe(true);
  });

  it("passes the app's own blobs, other tables and no rows", () => {
    expect(
      namesCommonDataBlob([
        { table, row: { id: own, object_storage_key: own } },
        { table: "tasks", row: { id: blob } },
      ]),
    ).toBe(false);
    expect(namesCommonDataBlob(undefined)).toBe(false);
  });
});

describe("exchangeKeyRefusal", () => {
  const own = `apps/notes/${TEST_USER_ID}/syncable/media/a.mp3`;
  const foreign = "apps/notes/someone-else/syncable/media/a.mp3";
  const fileRow = (id: string) => ({
    table: "_starkeep_sync_records",
    row: { id, object_storage_key: id },
  });

  it("passes keys under the caller's segment, and rows with no key", () => {
    expect(
      exchangeKeyRefusal(
        {
          records: [
            { objectStorageKey: dataRecordObjectKey(TEST_USER_ID, "image/jpeg", VALID_HASH) },
            { objectStorageKey: null },
          ],
          appSyncableRows: [fileRow(own), { table: "tasks", row: { id: "task-1" } }],
        },
        TEST_USER_ID,
      ),
    ).toBeNull();
  });

  it("refuses a file row, or a file-row delete, naming another user's key", () => {
    expect(exchangeKeyRefusal({ appSyncableRows: [fileRow(foreign)] }, TEST_USER_ID)).toMatch(
      /not under this user's segment/,
    );
    expect(
      exchangeKeyRefusal(
        { appSyncableRows: [{ table: "_starkeep_sync_records", where: { id: foreign } }] },
        TEST_USER_ID,
      ),
    ).toMatch(/not under this user's segment/);
  });

  it("refuses a key in the old layout, which names no user", () => {
    expect(
      exchangeKeyRefusal(
        { records: [{ objectStorageKey: `common-data/image/aa/${"a".repeat(64)}` }] },
        TEST_USER_ID,
      ),
    ).not.toBeNull();
  });
});

describe("the cloud's bytes watermark on /sync/exchange", () => {
  // The cloud reports, per author, how far every file it wants is in S3, so a
  // phone knows which uploads it still owes. It keeps the value in the
  // channel's own table, under the channel's own role.
  const COVERAGE_LOAD = /from "app_data"\."starkeep_drive___starkeep_byte_coverage"/;
  const COVERAGE_SAVE = /insert into "app_data"\."starkeep_drive___starkeep_byte_coverage"/;
  const testHlc = { wallTime: Date.UTC(2026, 0, 1), counter: 0, nodeId: "test" };

  function exchange(appId = "starkeep-drive") {
    return handler(
      signedEvent({
        appId,
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: {}, limit: 0 },
      }),
      context,
    );
  }

  /** One record from author `test` whose file is at `common-data/test-user/image/aa/aaa…`. */
  function storeWithOneRecord() {
    return fakeDsqlWithGrants()
      .on(RECORDS_SELECT, [recordRow({ id: "rec-1", type: "image/jpeg" })])
      .on(RECORDS_NODE_WATERMARKS, [{ node_id: "test", max_updated_at: TEST_HLC_FOR_LABELS }]);
  }

  it("walks forward from the value in Drive's schema and stores how far it got", async () => {
    const db = storeWithOneRecord().on(COVERAGE_LOAD, []).on(COVERAGE_SAVE, []);
    setDbFactory(db);
    s3Mock.on(HeadObjectCommand).resolves({});

    const res = await exchange();

    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["responderByteWatermarks"]).toEqual({ test: testHlc });
    const saved = db.calls(COVERAGE_SAVE);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.values).toEqual(expect.arrayContaining(["test", TEST_HLC_FOR_LABELS]));
  });

  it("stops at a file S3 does not have, and stores nothing new", async () => {
    const db = storeWithOneRecord().on(COVERAGE_LOAD, []).on(COVERAGE_SAVE, []);
    setDbFactory(db);
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));

    const res = await exchange();

    expect(bodyOf(res)["responderByteWatermarks"]).toEqual({});
    expect(db.calls(COVERAGE_SAVE)).toHaveLength(0);
    // The missing file asked once whether the cloud declines it. No record
    // carries the label, so the lookup reads no records by id.
    expect(db.calls(NO_CLOUD_LABELS)).toHaveLength(1);
    expect(db.calls(RECORDS_BY_IDS)).toHaveLength(0);
  });

  it("counts a file marked starkeep/no-cloud as held, since it refuses those bytes", async () => {
    const db = storeWithOneRecord()
      .on(COVERAGE_LOAD, [])
      .on(COVERAGE_SAVE, [])
      // `RECORDS_SELECT` answers the marked record by id.
      .on(NO_CLOUD_LABELS, [noCloudLabelRow("rec-1")]);
    setDbFactory(db);
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));

    const res = await exchange();

    expect(bodyOf(res)["responderByteWatermarks"]).toEqual({ test: testHlc });
  });

  it("omits the field, and still answers, when the channel's table is missing", async () => {
    // An app installed before the table existed. Requesters stop pushing
    // rather than ship rows whose uploads nothing would remember.
    const db = storeWithOneRecord().on(COVERAGE_LOAD, () => {
      throw Object.assign(
        new Error('relation "app_data.starkeep_drive___starkeep_byte_coverage" does not exist'),
        {
          code: "42P01",
        },
      );
    });
    setDbFactory(db);

    const res = await exchange();

    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).not.toHaveProperty("responderByteWatermarks");
  });

  it("needs no table on a per-app channel that carries no files", async () => {
    const db = fakeDsqlWithGrants().on(/from "platform"\."app_syncable_namespaces"/, []);
    setDbFactory(db);

    const res = await exchange("chsplit1");

    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body["responderByteWatermarks"]).toEqual(body["responderWatermarks"]);
    expect(db.calls(/_starkeep_byte_coverage/)).toHaveLength(0);
  });
});

describe("sync exchange request validation", () => {
  const DIGEST = /group by "node_id", substr/;
  const hlc = { wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "peer" };

  /** A store with nothing in it — every response here is about the request. */
  function emptyStore() {
    const db = fakeDsqlWithGrants()
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, [])
      .on(DIGEST, []);
    setDbFactory(db);
    return db;
  }

  function exchange(body: unknown) {
    return handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "POST",
        subPath: "/sync/exchange",
        body,
      }),
      context,
    );
  }

  it("400s a body it cannot read, rather than 500ing out of the query layer", async () => {
    // Signed, so not an anonymous surface — but a peer on an older build or a
    // field that drifted type used to reach `LIMIT ?` and `substr(…, 1, N)`
    // and come back as a 500. The failure is the caller's, and now says so.
    emptyStore();
    for (const body of [
      { watermarks: { peer: "not-an-hlc" } },
      { watermarks: [] },
      { watermarks: {}, records: { id: "x" } },
      { watermarks: {}, limit: "lots" },
    ]) {
      const res = await exchange(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it("clamps a limit far above the responder's own maximum", async () => {
    // `limit: 1e9` was a per-author scan of that size for the asking. An
    // author has to actually owe something for a scan to be planned at all,
    // hence the watermark row.
    const db = fakeDsqlWithGrants()
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, [{ node_id: "peer", max_updated_at: serializeHLC(hlc) }]);
    setDbFactory(db);
    const res = await exchange({ watermarks: {}, limit: 1e9 });
    expect(res.statusCode).toBe(200);

    const scans = db.calls(RECORDS_SELECT);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      // The scan asks for `limit + 1` — the extra row is how the responder
      // tells "that was everything" from "there is more".
      for (const value of scan.values) {
        if (typeof value === "number") expect(value).toBeLessThanOrEqual(1001);
      }
    }
  });

  it("serves a digest request, and says what width it used", async () => {
    // `verify()`'s half of the protocol, over the cloud handler rather than
    // the in-process transport it is otherwise only ever tested against. A
    // responder that answered without echoing the width would let two sides
    // compare buckets of different sizes and call it catastrophic divergence.
    emptyStore();
    const res = await exchange({
      watermarks: {},
      limit: 0,
      requestDigest: true,
      digestPrefixLength: 5,
    });
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toMatchObject({
      digest: [],
      digestPrefixLength: 5,
      digestScopes: ["common-data"],
    });
  });

  it("ignores an unusable digest width instead of failing on it", async () => {
    // Dropped rather than refused: the requester compares the echoed width
    // against what it asked for and declines to compare on a mismatch, which
    // resolves this one layer up without an error.
    emptyStore();
    const res = await exchange({
      watermarks: {},
      limit: 0,
      requestDigest: true,
      digestPrefixLength: "wide",
    });
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["digestPrefixLength"]).toBe(5);
  });

  it("does not include a digest when none was asked for", async () => {
    emptyStore();
    const res = await exchange({ watermarks: {} });
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["digest"]).toBeUndefined();
  });
});

describe("/app-data routes", () => {
  const NS_SELECT = /from "platform"\."app_syncable_namespaces"/;
  /** The stored row, whose size counts for the app's write. */
  const READ_BEFORE_WRITE = /left join "app_data"\."appdata1__notes"/;
  const notesNamespace = {
    app_id: "appdata1",
    tables_json: JSON.stringify([
      {
        name: "notes",
        pkColumns: ["id"],
        // The registry carries column types now, because the query parser
        // validates a filter value against its column before either engine
        // sees it.
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "text", type: "text", notNull: false, primaryKey: false },
          { name: "updated_at", type: "text", notNull: true, primaryKey: false },
          { name: "node_id", type: "text", notNull: true, primaryKey: false },
          { name: "deleted_at", type: "text", notNull: false, primaryKey: false },
        ],
      },
    ]),
    files_enabled: false,
  };

  it("404s an app that declared no appSpecificSyncable namespace", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, []));
    const res = await handler(
      signedEvent({ appId: "appdata0", method: "GET", subPath: "/app-data/db/notes" }),
      context,
    );
    expect(res.statusCode).toBe(404);
    expect(bodyOf(res)["error"]).toMatch(/did not declare appSpecificSyncable/);
    // Only a row 404 names a skip reason, so a client can tell the two apart.
    expect(bodyOf(res)).not.toHaveProperty("skipped");
  });

  it("inserts rows into a declared table via the LWW applier", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(READ_BEFORE_WRITE, [])
      .on(/insert into "app_data"\."appdata1__notes"/, [{ written: 1 }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/db/notes",
        body: { row: { id: "n1", text: "hi" } },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ ok: true, changes: 1 });
    const inserts = db.calls(/insert into "app_data"\."appdata1__notes"/);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values.slice(0, 2)).toEqual(["n1", "hi"]); // + updated_at, deleted_at
  });

  it("queries live rows of a declared table", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(/from "app_data"\."appdata1__notes" where "deleted_at" is null/, [
        { id: "n1", text: "hi", __ok0: "n1" },
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "appdata1", method: "GET", subPath: "/app-data/db/notes" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    // The reserved ordering alias is stripped before the row goes on the wire.
    expect(bodyOf(res)).toEqual({
      rows: [{ id: "n1", text: "hi" }],
      truncated: false,
      page_token: null,
    });
  });

  it("compiles a filter, a projection and an ordering into one statement", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(/from "app_data"\."appdata1__notes"/, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "GET",
        subPath: "/app-data/db/notes",
        query: {
          where: JSON.stringify({ text: { prefix: "hi" } }),
          select: "id",
          order: "id.desc",
          limit: "10",
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const sql = db.calls(/from "app_data"\."appdata1__notes"/)[0]!;
    // `prefix` is a half-open range rather than a LIKE pattern, so it seeks an
    // index and means the same thing on both engines.
    expect(sql.values).toContain("hi");
    expect(sql.values).toContain("hj");
    // The null position is explicit, because the two engines default it
    // differently.
    expect(sql.text).toMatch(/order by \("id" is null\) asc, "id" desc/);
    // One row past the limit, so a full page is distinguishable from a
    // complete result.
    expect(sql.values).toContain(11);
  });

  it("answers the flat order spelling with a Deprecation header, and JSON without one", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(/from "app_data"\."appdata1__notes"/, []);
    setDbFactory(db);
    const read = (order: string) =>
      handler(
        signedEvent({
          appId: "appdata1",
          method: "GET",
          subPath: "/app-data/db/notes",
          query: { select: "id", order },
        }),
        context,
      );

    const flat = await read("id.desc");
    expect(flat.statusCode).toBe(200);
    expect(flat.headers).toMatchObject({
      "Content-Type": "application/json",
      Deprecation: "@1794960000",
      Link: expect.stringMatching(/rel="deprecation"$/),
    });

    const json = await read(JSON.stringify([{ col: "id", dir: "desc" }]));
    expect(json.statusCode).toBe(200);
    expect(json.headers).not.toHaveProperty("Deprecation");
    // Both spellings compile to the same ordering.
    const [flatSql, jsonSql] = db.calls(/from "app_data"\."appdata1__notes"/);
    expect(jsonSql!.text).toBe(flatSql!.text);
  });

  it("refuses the flat parameter form the old grammar read as a filter", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [notesNamespace]));
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "GET",
        subPath: "/app-data/db/notes",
        query: { id: "n1" },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/is not a query parameter/);
  });

  // STA-166: the row route answers every thrown error with a 400 that carries the raw message.
  it.fails(
    "answers a server error, not a 400, when the database fails the query (CLOUD-RUN-027)",
    async () => {
      setDbFactory(
        fakeDsqlWithGrants()
          .on(NS_SELECT, [notesNamespace])
          .on(/from "app_data"\."appdata1__notes"/, () => {
            throw new Error("Connection terminated unexpectedly");
          }),
      );
      const res = await handler(
        signedEvent({ appId: "appdata1", method: "GET", subPath: "/app-data/db/notes" }),
        context,
      );
      expect(res.statusCode).not.toBe(400);
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(res.statusCode).toBeLessThan(600);
    },
  );

  it("aggregates without materializing the rows", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(/count\(\*\).*from "app_data"\."appdata1__notes"/, [{ n: "2" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "GET",
        subPath: "/app-data/db/notes",
        query: { aggregate: JSON.stringify({ n: { fn: "count" } }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ groups: [{ n: "2" }], truncated: false });
  });

  it("updates and soft-deletes rows through the applier", async () => {
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(READ_BEFORE_WRITE, [])
      .on(/update "app_data"\."appdata1__notes" set/, [{ written: 1 }]);
    setDbFactory(db);
    const patchRes = await handler(
      signedEvent({
        appId: "appdata1",
        method: "PATCH",
        subPath: "/app-data/db/notes",
        body: { where: { id: "n1" }, patch: { text: "new" } },
      }),
      context,
    );
    expect(patchRes.statusCode).toBe(200);
    expect(bodyOf(patchRes)).toEqual({ changes: 1 });

    const deleteRes = await handler(
      signedEvent({
        appId: "appdata1",
        method: "DELETE",
        subPath: "/app-data/db/notes",
        body: { where: { id: "n1" } },
      }),
      context,
    );
    expect(deleteRes.statusCode).toBe(200);
    expect(bodyOf(deleteRes)).toEqual({ changes: 1 });
    const updates = db.calls(/update "app_data"\."appdata1__notes" set/);
    expect(updates).toHaveLength(2);
    expect(updates[1]!.text).toMatch(/set "deleted_at"/);
    // Both name live rows only, so neither lands on a tombstone.
    expect(updates[0]!.text).toMatch(/"deleted_at" is null/);
    expect(updates[1]!.text).toMatch(/"deleted_at" is null/);
  });

  it("refuses an entry that is too large for the database, and writes nothing (APP-DATA-1160)", async () => {
    const stamp = serializeHLC({ wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "cloud" });
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(READ_BEFORE_WRITE, [{ id: "n1", text: "short", updated_at: stamp, deleted_at: null }]);
    setDbFactory(db);
    const text = "x".repeat(1_000_001);
    const requests = [
      ["POST", { row: { id: "n1", text } }],
      ["PATCH", { where: { id: "n1" }, patch: { text } }],
    ] as const;
    for (const [method, body] of requests) {
      const res = await handler(
        signedEvent({ appId: "appdata1", method, subPath: "/app-data/db/notes", body }),
        context,
      );
      expect(res.statusCode, method).toBe(400);
      expect(bodyOf(res), method).toEqual({
        error: "One text of an entry may hold at most 1 MB",
        code: "entry-too-large",
      });
    }
    expect(db.calls(/^(update|insert into) "app_data"/)).toEqual([]);
  });

  /** A fake whose writes to `notes` change nothing, and whose probe finds `probe`. */
  function unchangedWrites(probe: Record<string, unknown>[]) {
    return fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(READ_BEFORE_WRITE, [])
      .on(/^(update|insert into) "app_data"\."appdata1__notes"/, [])
      .on(/select "deleted_at", "updated_at" from "app_data"\."appdata1__notes"/, probe);
  }

  it("reports a skipped ifAbsent insert with 200 and the reason", async () => {
    const db = unchangedWrites([{ deleted_at: "1:0:n", updated_at: "1:0:n" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/db/notes",
        body: { row: { id: "n1", text: "seed" }, ifAbsent: true },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ ok: true, changes: 0, skipped: "deleted" });
    // The do-nothing insert, not the LWW upsert that would revive the row.
    expect(db.calls(/insert into "app_data"\."appdata1__notes"/)[0]!.text).toMatch(/do nothing/);
  });

  it("changes and syncs a row while the column for the HLC of each field is missing (MIGRATE-579)", async () => {
    __setPlatformStateReaderForTests(async () =>
      currentPlatformState(CLOUD_MIGRATION_CATALOG.filter((m) => !m.afterDeploy)),
    );
    const stamp = serializeHLC({ wallTime: Date.UTC(2026, 0, 2), counter: 0, nodeId: "cloud" });
    const row = { id: "n1", text: "new", updated_at: stamp, node_id: "cloud", deleted_at: null };
    const db = fakeDsqlWithGrants()
      .on(NS_SELECT, [notesNamespace])
      .on(READ_BEFORE_WRITE, [])
      .on(/update "app_data"\."appdata1__notes" set/, [{ written: 1 }])
      .on(/from "app_data"\."appdata1___starkeep_node_watermarks"/, [
        { table_name: "notes", node_id: "cloud", updated_at: stamp },
      ])
      .on(/from "app_data"\."appdata1__notes"/, [row]);
    setDbFactory(db);
    const patched = await handler(
      signedEvent({
        appId: "appdata1",
        method: "PATCH",
        subPath: "/app-data/db/notes",
        body: { where: { id: "n1" }, patch: { text: "new" } },
      }),
      context,
    );
    expect(patched.statusCode).toBe(200);
    const synced = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/sync/exchange",
        body: { watermarks: {} },
      }),
      context,
    );
    expect(synced.statusCode).toBe(200);
    const [entry, ...others] = bodyOf(synced)["appSyncableRows"] as Record<string, unknown>[];
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ table: "notes", row });
    expect(entry).not.toHaveProperty("fieldHlcs");
    expect(db.calls(/_starkeep_field_hlcs/)).toEqual([]);
  });

  it("404s a patch to a deleted row exactly as one to a missing row", async () => {
    const patch = {
      appId: "appdata1",
      method: "PATCH" as const,
      subPath: "/app-data/db/notes",
      body: { where: { id: "n1" }, patch: { text: "new" } },
    };
    setDbFactory(unchangedWrites([]));
    const missing = await handler(signedEvent(patch), context);
    setDbFactory(unchangedWrites([{ deleted_at: "1:0:n", updated_at: "1:0:n" }]));
    const deleted = await handler(signedEvent(patch), context);
    expect(missing.statusCode).toBe(404);
    expect(deleted.statusCode).toBe(404);
    expect(bodyOf(deleted)).toEqual(bodyOf(missing));
    expect(bodyOf(missing)).toMatchObject({ changes: 0, skipped: "missing" });
  });

  it("409s a patch whose ifUpdatedAt no longer matches", async () => {
    const db = unchangedWrites([{ deleted_at: null, updated_at: "2:0:n" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "PATCH",
        subPath: "/app-data/db/notes",
        body: { where: { id: "n1" }, patch: { text: "new" }, ifUpdatedAt: "1:0:n" },
      }),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res)).toMatchObject({ changes: 0, skipped: "stale" });
    expect(db.calls(/update "app_data"\."appdata1__notes"/)[0]!.values).toContain("1:0:n");
  });

  it("409s a plain write that lost LWW as superseded, on all three routes", async () => {
    // A live row with no stamp condition: the write's own stamp lost, and the
    // answer must not claim the write named a stamp.
    const writes = [
      { method: "POST" as const, body: { row: { id: "n1", text: "new" } } },
      { method: "PATCH" as const, body: { where: { id: "n1" }, patch: { text: "new" } } },
      { method: "DELETE" as const, body: { where: { id: "n1" } } },
    ];
    for (const { method, body } of writes) {
      setDbFactory(unchangedWrites([{ deleted_at: null, updated_at: "9999999999999:0:phone" }]));
      const res = await handler(
        signedEvent({ appId: "appdata1", method, subPath: "/app-data/db/notes", body }),
        context,
      );
      expect(res.statusCode, method).toBe(409);
      expect(bodyOf(res), method).toMatchObject({ changes: 0, skipped: "superseded" });
      expect(String(bodyOf(res)["error"]), method).not.toMatch(/stamp/);
    }
  });

  it("400s an ifUpdatedAt that is not a serialized HLC", async () => {
    setDbFactory(unchangedWrites([]));
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "PATCH",
        subPath: "/app-data/db/notes",
        body: { where: { id: "n1" }, patch: { text: "new" }, ifUpdatedAt: "yesterday" },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/ifUpdatedAt/);
  });

  it("400s a condition the route does not take, and writes nothing", async () => {
    // Dropping the condition would run the write unguarded: an ifUpdatedAt on
    // a POST would upsert over any change since the read.
    const writes = [
      {
        method: "POST" as const,
        body: { row: { id: "n1", text: "new" }, ifUpdatedAt: "1:0:n" },
        refused: /POST does not take ifUpdatedAt/,
      },
      {
        method: "PATCH" as const,
        body: { where: { id: "n1" }, patch: { text: "new" }, ifAbsent: true },
        refused: /PATCH does not take ifAbsent/,
      },
      {
        method: "DELETE" as const,
        body: { where: { id: "n1" }, ifAbsent: true },
        refused: /DELETE does not take ifAbsent/,
      },
    ];
    for (const { method, body, refused } of writes) {
      const db = unchangedWrites([]);
      setDbFactory(db);
      const res = await handler(
        signedEvent({ appId: "appdata1", method, subPath: "/app-data/db/notes", body }),
        context,
      );
      expect(res.statusCode, method).toBe(400);
      expect(String(bodyOf(res)["error"]), method).toMatch(refused);
      expect(db.calls(/^(update|insert into) "app_data"\."appdata1__notes"/), method).toHaveLength(
        0,
      );
    }
  });

  it("answers a delete of a deleted row with 200, and of a missing row with 404", async () => {
    const del = {
      appId: "appdata1",
      method: "DELETE" as const,
      subPath: "/app-data/db/notes",
      body: { where: { id: "n1" } },
    };
    setDbFactory(unchangedWrites([{ deleted_at: "1:0:n", updated_at: "1:0:n" }]));
    const again = await handler(signedEvent(del), context);
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again)).toEqual({ changes: 0, skipped: "deleted" });

    setDbFactory(unchangedWrites([]));
    const missing = await handler(signedEvent(del), context);
    expect(missing.statusCode).toBe(404);
    expect(bodyOf(missing)).toMatchObject({ changes: 0, skipped: "missing" });
  });

  it("400s writes to an undeclared table", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [notesNamespace]));
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/db/secrets",
        body: { row: { id: "x" } },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/did not declare app-syncable table/);
  });

  it("400s file operations when the app did not opt in to syncable files", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [notesNamespace]));
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/files/presign",
        body: { subKey: "pic.png", contentType: "image/png" },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/did not opt in to syncable files/);
  });

  // ---- Direct-to-S3 presign flow (todo 24/25) ----
  const filesNamespace = {
    app_id: "appdata1",
    // The installer persists the reserved index table into tables_json for any
    // files_enabled app (withFileRecordsTable), so the applier knows its pk.
    // Both tables carry column types, because the namespace store refuses a
    // registry row without them.
    tables_json: JSON.stringify([
      appSyncableTableInfo("notes", [
        { name: "id", type: "text", notNull: true, primaryKey: true },
      ]),
      FILE_RECORDS_TABLE_INFO,
    ]),
    files_enabled: true,
  };
  // The reserved index table the applier reads/writes for app-private files.
  const FILE_RECORDS_SELECT = /from "app_data"\."appdata1___starkeep_sync_records"/;
  const FILE_RECORDS_INSERT = /insert into "app_data"\."appdata1___starkeep_sync_records"/;
  const fileRow = {
    id: "apps/appdata1/test-user/syncable/cover",
    object_storage_key: "apps/appdata1/test-user/syncable/cover",
    content_hash: "c".repeat(64),
    mime_type: "image/png",
    size_bytes: 21,
    original_filename: null,
    origin_app_id: "appdata1",
    deleted_at: null,
  };

  it("presigns an app-data file PUT URL, keyed under the app's syncable prefix", async () => {
    const db = fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]).on(FILE_RECORDS_SELECT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/files/presign",
        body: { subKey: "cover", contentType: "image/png", contentHash: "c".repeat(64) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body["key"]).toBe("apps/appdata1/test-user/syncable/cover");
    expect(String(body["url"])).toContain("fake-bucket");
    // The broker never reads or writes bytes on the presign path.
    expect(db.calls(FILE_RECORDS_INSERT)).toHaveLength(0);
    // The subKey is a stable app-chosen name, not a hash, so the app declares
    // this upload's hash and it is pinned: S3 then rejects any other body and
    // stores a whole-file SHA-256. A rewrite of the same name pins its own.
    expect(body["checksumSha256"]).toBe(Buffer.from("c".repeat(64), "hex").toString("base64"));
    expect(String(body["url"])).toContain("x-amz-checksum-sha256");
  });

  it("refuses an app-data presign without the upload's hash", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]).on(FILE_RECORDS_SELECT, []));
    for (const contentHash of [undefined, "not-a-hash", "C".repeat(64)]) {
      const res = await handler(
        signedEvent({
          appId: "appdata1",
          method: "POST",
          subPath: "/app-data/files/presign",
          body: {
            subKey: "cover",
            contentType: "image/png",
            ...(contentHash ? { contentHash } : {}),
          },
        }),
        context,
      );
      expect(res.statusCode, String(contentHash)).toBe(400);
      expect(String(bodyOf(res)["error"])).toMatch(/contentHash/);
    }
  });

  it("registers the index row for a presigned upload without holding bytes", async () => {
    const db = fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]).on(FILE_RECORDS_INSERT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/files/cover/record",
        body: { contentHash: "c".repeat(64), mimeType: "image/png", sizeBytes: 21 },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["key"]).toBe("apps/appdata1/test-user/syncable/cover");
    expect(db.calls(FILE_RECORDS_INSERT)).toHaveLength(1);
  });

  it("400s register without the required metadata", async () => {
    setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]));
    const res = await handler(
      signedEvent({
        appId: "appdata1",
        method: "POST",
        subPath: "/app-data/files/cover/record",
        body: { mimeType: "image/png" },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res)["error"]).toMatch(/contentHash, mimeType, and sizeBytes/);
  });

  it("GET presigns from the index row (no byte download), 404s when absent", async () => {
    const present = fakeDsqlWithGrants()
      .on(NS_SELECT, [filesNamespace])
      .on(FILE_RECORDS_SELECT, [fileRow]);
    setDbFactory(present);
    const found = await handler(
      signedEvent({ appId: "appdata1", method: "GET", subPath: "/app-data/files/cover" }),
      context,
    );
    expect(found.statusCode).toBe(200);
    expect(typeof bodyOf(found)["url"]).toBe("string");

    const absent = fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]).on(FILE_RECORDS_SELECT, []);
    setDbFactory(absent);
    const gone = await handler(
      signedEvent({ appId: "appdata1", method: "GET", subPath: "/app-data/files/cover" }),
      context,
    );
    expect(gone.statusCode).toBe(404);
  });

  // ---- Batch playback URLs ----
  //
  // The per-file GET above costs one request per file. A client that needs
  // several at once spends a Lambda slot per file on its own proxy while it
  // waits for one here, so a few parallel requests can exhaust the concurrency
  // ceiling.
  describe("POST /app-data/file-urls", () => {
    const backRow = { ...fileRow, id: "apps/appdata1/test-user/syncable/back" };
    /** Index rows keyed by the id the applier binds into the select. */
    const rowsById = (present: Record<string, unknown>[]) => (q: { values: unknown[] }) => {
      const wanted = q.values.find((v) => typeof v === "string" && String(v).startsWith("apps/"));
      return present.filter((r) => r["id"] === wanted);
    };

    it("resolves several subKeys in one request", async () => {
      const db = fakeDsqlWithGrants()
        .on(NS_SELECT, [filesNamespace])
        .on(FILE_RECORDS_SELECT, rowsById([fileRow, backRow]));
      setDbFactory(db);
      const res = await handler(
        signedEvent({
          appId: "appdata1",
          method: "POST",
          subPath: "/app-data/file-urls",
          body: { subKeys: ["cover", "back"] },
        }),
        context,
      );
      expect(res.statusCode).toBe(200);
      const urls = bodyOf(res)["urls"] as Record<string, string>;
      expect(Object.keys(urls).sort()).toEqual(["back", "cover"]);
      expect(typeof urls["cover"]).toBe("string");
    });

    it("omits a subKey with no index row instead of failing the batch", async () => {
      const db = fakeDsqlWithGrants()
        .on(NS_SELECT, [filesNamespace])
        .on(FILE_RECORDS_SELECT, rowsById([fileRow]));
      setDbFactory(db);
      const res = await handler(
        signedEvent({
          appId: "appdata1",
          method: "POST",
          subPath: "/app-data/file-urls",
          body: { subKeys: ["cover", "missing"] },
        }),
        context,
      );
      // 200 with a short result, not the 404 the single-file route returns:
      // one absent clip must not cost the caller the rest of the batch.
      expect(res.statusCode).toBe(200);
      expect(Object.keys(bodyOf(res)["urls"] as object)).toEqual(["cover"]);
    });

    it("400s on a malformed or oversized subKeys list", async () => {
      const cases: unknown[] = [
        [],
        ["ok", 7],
        "cover",
        Array.from({ length: 201 }, (_, i) => `k${i}`),
      ];
      for (const subKeys of cases) {
        setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [filesNamespace]));
        const res = await handler(
          signedEvent({
            appId: "appdata1",
            method: "POST",
            subPath: "/app-data/file-urls",
            body: { subKeys },
          }),
          context,
        );
        expect(res.statusCode).toBe(400);
      }
    });

    it("refuses the batch when the app did not enable files", async () => {
      // "This file does not exist" is a per-item outcome, but "you may not ask"
      // is a caller error — it must not hide inside a partial result.
      const noFiles = { ...filesNamespace, files_enabled: false };
      setDbFactory(fakeDsqlWithGrants().on(NS_SELECT, [noFiles]));
      const res = await handler(
        signedEvent({
          appId: "appdata1",
          method: "POST",
          subPath: "/app-data/file-urls",
          body: { subKeys: ["cover"] },
        }),
        context,
      );
      expect(res.statusCode).toBe(400);
      expect(bodyOf(res)["error"]).toMatch(/did not opt in to syncable files/);
    });
  });
});

// ---- parentId / notLabel filters (media plan item 3) ----
//
// These exist to delete an O(library) scan: the resize path used to list every
// readable record and filter client-side, which was not only slow but *wrong*
// above the page limit — a record outside the first page read as "no thumbnail
// exists yet" and got one derived again.
describe("GET /data/records filters", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" }];

  it("pushes a deduplicated id list into the authorized record query", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "a", type: "image/jpeg" }),
      recordRow({ id: "b", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ id: { in: ["b", "a", "b"] } }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const sql = db.calls(RECORDS_SELECT)[0]!;
    expect(sql.text).toContain('"id" in');
    expect(sql.values).toEqual(expect.arrayContaining(["a", "b"]));
    expect(bodyOf(res)).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("rejects an oversized in-list before querying records", async () => {
    const db = fakeDsqlWithGrants(grants);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: {
          where: JSON.stringify({
            id: { in: Array.from({ length: 501 }, (_, index) => `id-${index}`) },
          }),
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(db.calls(RECORDS_SELECT)).toHaveLength(0);
  });

  it("pushes a parent predicate into the query rather than filtering after it", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "child-1", type: "image/jpeg", parent_id: "parent-1" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ parent_id: "parent-1" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const sql = db.calls(RECORDS_SELECT)[0]!;
    expect(sql.text).toContain('"parent_id" =');
    expect(sql.values).toContain("parent-1");
  });

  // "Originals only" for a grid. JSON `null` says it directly, where the
  // parameter set needed a `none` sentinel: `?parentId=` was indistinguishable
  // from a caller that built its query string from an undefined variable.
  it("compiles a null parent as IS NULL", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []);
    setDbFactory(db);
    await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ parent_id: null }) },
      }),
      context,
    );
    expect(db.calls(RECORDS_SELECT)[0]!.text).toContain('"parent_id" is null');
  });

  it("pushes notLabel into the query as a negated label filter", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { notLabel: "photos/rendition" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const sql = db.calls(RECORDS_SELECT)[0]!;
    expect(sql.text).toContain("not exists");
    expect(sql.values).toContain("photos");
    expect(sql.values).toContain("rendition");
  });

  it("rejects a malformed notLabel rather than ignoring it", async () => {
    setDbFactory(fakeDsqlWithGrants(grants));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { notLabel: "no-slash-here" },
      }),
      context,
    );
    // Silently ignoring it would return renditions mixed into the grid, which
    // looks like the filter working on a small library.
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/notLabel/);
  });

  it("combines parentId with a label filter", async () => {
    const db = fakeDsqlWithGrants(grants)
      // The reverse query is a parsed query now, so the grant and the
      // soft-delete predicate precede the caller's `app_id` in the WHERE list.
      .on(/from "common_data"\."record_labels" where .*"app_id" = /, [
        {
          record_id: "child-1",
          app_id: "photos",
          key: "thumbnail",
          value: "",
          record_type: "image/jpeg",
          created_at: serializeHLC({ wallTime: 1, counter: 0, nodeId: "n" }),
          updated_at: serializeHLC({ wallTime: 1, counter: 0, nodeId: "n" }),
          node_id: "n",
          deleted_at: null,
        },
      ])
      .on(RECORDS_SELECT, [
        recordRow({ id: "child-1", type: "image/jpeg", parent_id: "parent-1" }),
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: {
          label: "photos/thumbnail",
          where: JSON.stringify({ parent_id: "parent-1" }),
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    // The hydration query carries the parent constraint, so "a thumbnail *of
    // this record*" is one lookup rather than a label scan plus a client-side
    // parent check.
    const hydrate = db.calls(RECORDS_SELECT).at(-1)!;
    expect(hydrate.text).toContain('"parent_id" =');
    expect(hydrate.values).toContain("parent-1");
  });
});

// ---- The archive gate is gone ----
//
// Apps used to assert `ladderComplete` here. The platform now decides
// archiving from the stand-in columns it can check itself — see
// `stand-ins.test.ts` — so the route must not answer: an app still calling it
// is asking for something that no longer happens.
describe("POST /data/records/:id/archive-gate", () => {
  it("no longer exists", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/data/records/rec-1/archive-gate",
        body: { ladderComplete: true },
      }),
      context,
    );
    expect(res.statusCode).toBe(404);
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0);
  });
});

// ---- Availability and restore (media plan item 5b) ----
//
// The guarantee under test: **a read never restores implicitly**. Without it, a
// future slideshow feature would thaw an entire archive one image at a time,
// each thaw costing money and twelve hours, with nothing in the call path
// looking wrong. Every case below is either "the caller is told before trying"
// or "the caller is refused rather than silently committed".
describe("availability and restore", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" }];
  const archivedKey = `common-data/test-user/image/aa/${"a".repeat(64)}`;

  function archivedRow(over: Record<string, unknown> = {}) {
    return {
      object_storage_key: archivedKey,
      state: "archived",
      tier: "DEEP_ARCHIVE",
      expected_latency_hours: 12,
      ready_at_ms: null,
      restored_until_ms: null,
      observed_at_ms: 1,
      ...over,
    };
  }

  it("reports instant for an object nothing has moved", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records" }),
      context,
    );
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    // Defaulting to instant is what makes staleness fail safe: a wrong answer
    // costs a recoverable 409 from the read path, where defaulting to archived
    // would make every record look unreadable until proven otherwise.
    expect(body.records[0]!["availability"]).toEqual({ state: "instant" });
  });

  it("reports archived, with the tier and the wait, on the listing itself", async () => {
    const db = fakeDsqlWithGrants(grants, [archivedRow()]).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records" }),
      context,
    );
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    // On the listing the client already fetched — so unreadability is known
    // before anything is attempted, rather than discovered as a stalled image.
    expect(body.records[0]!["availability"]).toEqual({
      state: "archived",
      tier: "DEEP_ARCHIVE",
      expectedLatencyHours: 12,
    });
  });

  it("refuses a file-url for archived bytes with 409, and does not restore", async () => {
    const db = fakeDsqlWithGrants(grants, [archivedRow()]).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records/rec-1/file-url" }),
      context,
    );
    expect(res.statusCode).toBe(409);
    const body = bodyOf(res);
    expect(body["error"]).toBe("ObjectArchived");
    expect(body["availability"]).toMatchObject({ tier: "DEEP_ARCHIVE" });
    // The refusal names the thaw route. `/restore` takes a delete back, and
    // answers a live record 409 `NotDeleted`.
    expect(body["detail"]).toContain("POST /data/records/:id/thaw-archive");
    // Nothing was written: a read must not have side effects, least of all
    // billable ones.
    expect(db.calls(/insert into "common_data"\."object_availability"/)).toHaveLength(0);
  });

  it("409s a read of bytes already being restored rather than queueing another", async () => {
    const db = fakeDsqlWithGrants(grants, [
      archivedRow({ state: "restoring", ready_at_ms: 1_700_000_000_000 }),
    ]).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records/rec-1/file-url" }),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res)["error"]).toBe("ObjectRestoring");
  });

  describe("POST /data/records/:id/thaw-archive", () => {
    function archivedDb() {
      return fakeDsqlWithGrants(grants, [archivedRow()]).on(RECORDS_SELECT, [
        recordRow({
          id: "rec-1",
          type: "image/jpeg",
          object_storage_key: archivedKey,
          size_bytes: 5 * 1024 ** 3,
        }),
      ]);
    }

    // The cost and the wait are invisible at the moment someone clicks.
    // Returning them as a distinct step is what makes them a decision rather
    // than a discovery.
    it("returns an estimate and does nothing without confirmation", async () => {
      const db = archivedDb();
      setDbFactory(db);
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: {},
        }),
        context,
      );
      expect(res.statusCode).toBe(200);
      const body = bodyOf(res);
      expect(body["confirmRequired"]).toBe(true);
      const estimate = body["estimate"] as Record<string, unknown>;
      expect(estimate["tier"]).toBe("Standard");
      expect(estimate["estimatedHours"]).toBe(12);
      expect(Number(estimate["estimatedCostUsd"])).toBeGreaterThan(0);
      expect(db.calls(/insert into "common_data"\."object_availability"/)).toHaveLength(0);
    });

    it("issues the restore only on explicit confirmation", async () => {
      const db = archivedDb();
      setDbFactory(db);
      s3Mock.on(RestoreObjectCommand).resolves({});
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { confirm: true },
        }),
        context,
      );
      expect(res.statusCode).toBe(200);
      expect(bodyOf(res)["restoring"]).toBe(true);
      expect(db.calls(/insert into "common_data"\."object_availability"/)).toHaveLength(1);
    });

    // The gap this closes: the endpoint used to record `restoring` and thaw
    // nothing, which is worse than not having it — it reports progress on a
    // restore nobody started, and the object never becomes readable.
    it("actually asks S3 to thaw the object", async () => {
      setDbFactory(archivedDb());
      s3Mock.on(RestoreObjectCommand).resolves({});
      await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { confirm: true },
        }),
        context,
      );
      const calls = s3Mock.commandCalls(RestoreObjectCommand);
      expect(calls, "no RestoreObject was issued").toHaveLength(1);
      const input = calls[0]!.args[0].input as {
        RestoreRequest?: { Days?: number; GlacierJobParameters?: { Tier?: string } };
      };
      expect(input.RestoreRequest?.GlacierJobParameters?.Tier).toBe("Standard");
      // The thawed copy is held long enough that a print session or an export
      // does not re-thaw the same object; the charge is per restore.
      expect(input.RestoreRequest?.Days).toBeGreaterThan(1);
    });

    it("does not ask S3 to thaw anything when only an estimate was requested", async () => {
      setDbFactory(archivedDb());
      s3Mock.on(RestoreObjectCommand).resolves({});
      await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: {},
        }),
        context,
      );
      expect(s3Mock.commandCalls(RestoreObjectCommand)).toHaveLength(0);
    });

    // Standard rather than Bulk by default: the difference is hundredths of a
    // cent and thirty-six hours.
    it("defaults to the fast tier and lets a caller opt into the cheap one", async () => {
      setDbFactory(archivedDb());
      const bulk = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { tier: "Bulk" },
        }),
        context,
      );
      const estimate = bodyOf(bulk)["estimate"] as Record<string, unknown>;
      expect(estimate["tier"]).toBe("Bulk");
      expect(estimate["estimatedHours"]).toBe(48);
    });

    // Two clients racing on one archived record is ordinary, not an error.
    it("reports an already-readable record without restoring it", async () => {
      const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
        recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey }),
      ]);
      setDbFactory(db);
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { confirm: true },
        }),
        context,
      );
      expect(res.statusCode).toBe(200);
      expect(bodyOf(res)["alreadyReadable"]).toBe(true);
      expect(db.calls(/insert into "common_data"\."object_availability"/)).toHaveLength(0);
    });

    it("does not queue a second restore for bytes already thawing", async () => {
      const db = fakeDsqlWithGrants(grants, [archivedRow({ state: "restoring" })]).on(
        RECORDS_SELECT,
        [recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey })],
      );
      setDbFactory(db);
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { confirm: true },
        }),
        context,
      );
      expect(bodyOf(res)["alreadyRestoring"]).toBe(true);
      expect(db.calls(/insert into "common_data"\."object_availability"/)).toHaveLength(0);
    });

    // A read grant is enough to *ask*. Requiring write access would leave a
    // read-only app able to see that a record is archived and unable to act.
    it("403s a caller with no read grant on the type", async () => {
      setDbFactory(
        fakeDsqlWithGrants([{ type_id: "audio/mp3", access: "read" }], [archivedRow()]).on(
          RECORDS_SELECT,
          [recordRow({ id: "rec-1", type: "image/jpeg", object_storage_key: archivedKey })],
        ),
      );
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/data/records/rec-1/thaw-archive",
          body: { confirm: true },
        }),
        context,
      );
      expect(res.statusCode).toBe(403);
    });
  });
});

// ---- Sync blob downloads go through CloudFront (media plan item 4) ----
//
// The signing chokepoint itself is covered in cloudfront-signing.test.ts. What
// is covered here is that the route the *sync engine* uses actually reaches it:
// HttpObjectStorageAdapter.getStream asks GET /files/{key}/presign, and if that
// handed back an S3 presigned URL the sync path would quietly keep paying
// origin egress with no edge caching, and nothing would look wrong.
describe("GET /files/{key}/presign — the sync download path", () => {
  const commonDataImageKey = `common-data/test-user/image/aa/${"a".repeat(64)}`;

  it("signs common-data bytes through CloudFront, not S3", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]));
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: `/files/${commonDataImageKey}/presign`,
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const url = String(bodyOf(res)["url"]);
    expect(url).toContain(CF_DOMAIN);
    expect(url).toContain("Signature=");
    // Not an S3 presigned URL — those carry SigV4 query parameters.
    expect(url).not.toContain("X-Amz-Signature");
  });

  // SHARED-214: an own address answers no `common-data/*` path, so a page there
  // must get a URL on the main address, whatever host the request came from.
  it("signs on the main address for a request from an app's own address", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]));
    s3Mock.on(HeadObjectCommand).resolves({});
    const event = signedEvent({
      appId: "app1",
      method: "GET",
      subPath: `/files/${commonDataImageKey}/presign`,
    });
    event.headers = {
      ...event.headers,
      "x-starkeep-viewer-host": "app1.cloud.example.com",
      "x-starkeep-host-mode": "own",
    };
    const res = await handler(event, context);
    expect(res.statusCode).toBe(200);
    expect(new URL(String(bodyOf(res)["url"])).host).toBe(CF_DOMAIN);
  });

  // CloudFront never serves apps/*, so app-syncable bytes must stay on S3
  // presign. Routing them through the distribution would need a second origin
  // and a second grant model for no benefit — they are not common data.
  it("leaves app-syncable bytes on S3 presign", async () => {
    setDbFactory(
      fakeDsqlWithGrants().on(/from "platform"\."app_syncable_namespaces"/, [
        {
          app_id: "app1",
          tables_json: JSON.stringify([FILE_RECORDS_TABLE_INFO]),
          files_enabled: true,
        },
      ]),
    );
    s3Mock.on(HeadObjectCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/files/apps/app1/test-user/syncable/cover/presign",
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const url = String(bodyOf(res)["url"]);
    expect(url).toContain("X-Amz-Signature");
    expect(url).not.toContain(CF_DOMAIN);
  });

  it("404s a key with no object behind it", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]));
    s3Mock.on(HeadObjectCommand).rejects({ name: "NotFound", $metadata: { httpStatusCode: 404 } });
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: `/files/${commonDataImageKey}/presign`,
      }),
      context,
    );
    expect(res.statusCode).toBe(404);
  });
});

// ---- Variant resolution by target long edge (media plan item 3b) ----
//
// The resolution rules are tested in protocol-primitives and the gathering in
// storage-sqlite. What is tested here is the *contract at the edge*: a request
// that is malformed must be refused rather than answered as though it were
// valid, because a caller that asked in pixels precisely so it would not have
// to reason about size classes has no way to notice a silently-empty answer.
describe("GET /data/records derived children", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" }];

  async function request(query: Record<string, string>) {
    setDbFactory(fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []));
    return handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records", query }),
      context,
    );
  }

  // `variant` lists every derived child of the record, with its dimensions.
  it("accepts a variant label, and answers with candidates", async () => {
    const res = await request({ variant: "photos/derived" });
    expect(res.statusCode).toBe(200);
  });

  // A size of the original is a content read at a size, answered from its
  // stand-ins, so the listing no longer takes one.
  it("refuses variantLongEdge, which is no longer a parameter", async () => {
    const res = await request({ variant: "photos/derived", variantLongEdge: "400" });
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/"variantLongEdge" is not a parameter/);
  });

  it("rejects a malformed variant label", async () => {
    const res = await request({ variant: "no-slash" });
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/variant must be of the form/);
  });

  // The behaviour this whole metadata-over-sync change exists to restore.
  //
  // A rendition derived on a laptop reaches the cloud through sync. Before its
  // dimensions travelled with it, the cloud held the child record and no
  // metadata row, `signCandidatesForPage` dropped the dimensionless candidate,
  // and the record reported *no renditions at all* — indistinguishable from
  // "nothing has been derived yet", which is what sent Photos into a
  // derivation loop against a complete ladder.
  it("reports a synced rendition with dimensions as a candidate", async () => {
    const labelRow = {
      record_id: "child-1",
      app_id: "photos",
      key: "rendition",
      value: "medium",
      record_type: "image/jpeg",
      created_at: TEST_HLC_FOR_LABELS,
      updated_at: TEST_HLC_FOR_LABELS,
      node_id: "test",
      deleted_at: null,
    };
    const db = fakeDsqlWithGrants(grants)
      // More specific than RECORDS_SELECT and registered first, since routes
      // match in registration order: this is the child lookup, not the page.
      .on(/from "common_data"\."records" where "parent_id" in/, [
        recordRow({ id: "child-1", type: "image/jpeg", parent_id: "rec-1" }),
      ])
      .on(RECORDS_SELECT, [recordRow({ id: "rec-1", type: "image/jpeg" })])
      .on(/from "common_data"\."record_labels" where "record_id" in/, [labelRow])
      .on(IMAGE_META_SELECT, [{ record_id: "child-1", width: 1280, height: 960 }]);
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "GET",
        subPath: "/data/records",
        query: { variant: "photos/rendition" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as {
      records: Array<{ variant_candidates?: Array<Record<string, unknown>> }>;
    };
    const candidates = body.records[0]!.variant_candidates!;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      id: "child-1",
      label_value: "medium",
      width: 1280,
      height: 960,
      long_edge: 1280,
    });
  });

  // Omitting the parameter must not start listing children — the extra child
  // query is not free, and most callers do not pass it.
  it("does no variant work when the parameter is absent", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, [
      recordRow({ id: "rec-1", type: "image/jpeg" }),
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "app1", method: "GET", subPath: "/data/records" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { records: Array<Record<string, unknown>> };
    expect(body.records[0]!["variant_candidates"]).toBeUndefined();
    // One records query besides the size summary's stand-in lookup: no
    // variant child lookup happened.
    expect(db.calls(RECORDS_SELECT).filter((q) => !STAND_INS_OF_PAGE.test(q.text))).toHaveLength(1);
  });
});

// ---- Verified uploads: the checksum pinned into the presigned PUT ----
//
// The property under test is that the broker decides what may be written at a
// content-addressed key, and the uploader has no say in it. Everything else
// here follows from that.
describe("POST /files/presign pins the expected checksum", () => {
  const hash = "b".repeat(64);
  const commonDataKey = `common-data/test-user/image/bb/${hash}`;
  const expectedChecksum = Buffer.from(hash, "hex").toString("base64");

  // Every presign first asks which records are marked no-cloud.
  // `fakeDsqlWithGrants` answers none by default, the ordinary case; the
  // refusal test answers with its own label and record.

  it("derives the checksum from the content-addressed key and returns it", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: commonDataKey, contentType: "image/jpeg" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body["checksumSha256"]).toBe(expectedChecksum);
    // Signed into the URL, not merely advertised beside it — otherwise an
    // uploader could drop the header and write whatever it liked.
    expect(String(body["url"])).toContain("x-amz-checksum-sha256");
  });

  it("builds the key from a type and a hash, under the caller's user", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { type: "image/jpeg", contentHash: hash, contentType: "image/jpeg" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["key"]).toBe(commonDataKey);
    expect(bodyOf(res)["checksumSha256"]).toBe(expectedChecksum);
  });

  it("refuses a key under another user's segment", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: `common-data/someone-else/image/bb/${hash}` },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  // The caller never supplies the checksum, so it cannot lie about it. A body
  // field is ignored rather than honoured: honouring it would reduce the
  // guarantee to "the uploader verified its own bytes", which is no guarantee.
  // The residency decision on the cloud node elides a no-cloud record's blob,
  // but a fetch-time decision cannot stop an inbound *push*. Without this
  // refusal any node could upload the bytes and the constraint would be
  // advisory — a guarantee only one side of a transfer enforces is not one.
  it("refuses to presign a write for a record marked starkeep/no-cloud", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }])
      .on(NO_CLOUD_LABELS, [noCloudLabelRow("rec-nc")])
      .on(RECORDS_BY_IDS, [
        recordRow({ id: "rec-nc", type: "image/jpeg", object_storage_key: commonDataKey }),
      ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: commonDataKey },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(String(bodyOf(res)["error"])).toMatch(/no-cloud/);
  });

  // ---- Declared retrieval intent (media plan items 5 / 5b) ----
  //
  // The app declares latency it can tolerate; the broker decides the storage
  // class and tags, and binds both into the signature. Every assertion below
  // is about the broker deciding rather than the uploader.
  describe("declared retrieval intent", () => {
    it("defaults to instant when the caller says nothing", async () => {
      setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign",
          body: { key: commonDataKey },
        }),
        context,
      );
      // A write that forgot to think about retrieval must not produce something
      // that takes twelve hours to read.
      expect(bodyOf(res)["intent"]).toBe("instant");
      expect(bodyOf(res)["tagging"]).toBeUndefined();
    });

    it("tags an archive-intent write so a lifecycle rule can find it later", async () => {
      setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign",
          body: { key: commonDataKey, intent: "archive" },
        }),
        context,
      );
      expect(bodyOf(res)["intent"]).toBe("archive");
      expect(bodyOf(res)["tagging"]).toEqual({ "starkeep:intent": "archive" });
    });

    // Both tiers land in Intelligent-Tiering. `archive` is *not* written
    // straight to Deep Archive, because the transition is gated on the record's
    // ladder being complete and on a hold period — neither known at write time.
    // Freezing on write would freeze originals whose ladder does not exist yet,
    // which is exactly when the original is the only readable copy.
    it("writes both intents to Intelligent-Tiering, gating the freeze elsewhere", async () => {
      for (const intent of ["instant", "archive"]) {
        setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
        const res = await handler(
          signedEvent({
            appId: "app1",
            method: "POST",
            subPath: "/files/presign",
            body: { key: commonDataKey, intent },
          }),
          context,
        );
        expect(bodyOf(res)["storageClass"], intent).toBe("INTELLIGENT_TIERING");
      }
    });

    it("binds the storage class and tags into the signature", async () => {
      setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign",
          body: { key: commonDataKey, intent: "archive" },
        }),
        context,
      );
      const url = String(bodyOf(res)["url"]);
      // Signed, not merely advertised: an unsigned header is one the uploader
      // can drop, which would let it choose its own tier and tag its way into
      // (or out of) a lifecycle rule it was never granted.
      expect(url).toContain("x-amz-storage-class");
      expect(url).toContain("x-amz-tagging");
    });

    // Defaulting a typo would be silently wrong in both directions: "instant"
    // costs money quietly, "archive" puts bytes behind a 48-hour thaw nobody
    // asked for. Neither announces itself.
    it("refuses an unrecognized intent rather than defaulting", async () => {
      setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign",
          body: { key: commonDataKey, intent: "archve" },
        }),
        context,
      );
      expect(res.statusCode).toBe(400);
      expect(String(bodyOf(res)["error"])).toMatch(/intent must be one of/);
    });
  });

  it("ignores a caller-supplied checksum in favour of the key's", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: {
          key: commonDataKey,
          checksumSha256: Buffer.from("f".repeat(64), "hex").toString("base64"),
        },
      }),
      context,
    );
    expect(bodyOf(res)["checksumSha256"]).toBe(expectedChecksum);
  });

  it("refuses a declared hash that disagrees with the one a common-data key names", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: commonDataKey, contentHash: "f".repeat(64) },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res)["error"])).toMatch(/disagrees/);
  });

  // An app-syncable key is a name, not a hash, so the uploader declares the
  // hash and it is pinned the same way: every object carries a whole-file
  // SHA-256, which is what a node proves a cloud copy against.
  it("pins the declared hash for a key that does not name its own", async () => {
    setDbFactory(fakeDsqlWithGrants());
    const appKey = "apps/app1/test-user/syncable/cover";
    const declared = "d".repeat(64);
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: appKey, contentHash: declared },
      }),
      context,
    );
    expect(res.statusCode, JSON.stringify(bodyOf(res))).toBe(200);
    expect(bodyOf(res)["checksumSha256"]).toBe(Buffer.from(declared, "hex").toString("base64"));
    expect(String(bodyOf(res)["url"])).toContain("x-amz-checksum-sha256");

    const missing = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign",
        body: { key: appKey },
      }),
      context,
    );
    expect(missing.statusCode).toBe(400);
    expect(String(bodyOf(missing)["error"])).toMatch(/contentHash is required/);
  });
});

// ---- The uploader's batch presign ----
//
// One request answers presence and signs every PUT for up to 32 files. Each
// item gets the single route's checks, so the batch cannot widen what a caller
// may write; it only removes the HEAD and the per-file round trip.
describe("POST /files/presign-batch", () => {
  const hashOf = (c: string) => c.repeat(64);
  const keyOf = (c: string) => `common-data/test-user/image/${c}${c}/${hashOf(c)}`;

  it("answers present, signed, refused, error and absent in the request's order", async () => {
    const present = keyOf("1");
    const missing = keyOf("2");
    const excluded = keyOf("3");
    const foreign = `common-data/someone-else/image/44/${hashOf("4")}`;
    const parts = keyOf("5");
    const db = fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }])
      .on(NO_CLOUD_LABELS, [noCloudLabelRow("rec-nc")])
      .on(RECORDS_BY_IDS, [
        recordRow({ id: "rec-nc", type: "image/jpeg", object_storage_key: excluded }),
      ]);
    setDbFactory(db);
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
    s3Mock.on(HeadObjectCommand, { Key: present }).resolves({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/presign-batch",
        body: {
          items: [
            { key: present, contentType: "image/jpeg", sizeBytes: 10 },
            { key: missing, contentType: "image/jpeg", sizeBytes: 20 },
            { key: excluded, sizeBytes: 30 },
            { key: foreign, sizeBytes: 40 },
            { key: parts, sizeBytes: 50, sign: false },
          ],
          report: { state: "running", queue: { fast: 1, full: 4, blocked: 0 } },
        },
      }),
      context,
    );

    expect(res.statusCode).toBe(200);
    const answers = (bodyOf(res) as { answers: Array<Record<string, unknown>> }).answers;
    expect(answers.map((a) => [a["key"], a["status"]])).toEqual([
      [present, "present"],
      [missing, "signed"],
      [excluded, "refused"],
      [foreign, "error"],
      [parts, "absent"],
    ]);
    // Signed exactly as the single route signs: the checksum pinned into the
    // URL, and returned so the uploader can echo it.
    expect(answers[1]!["checksumSha256"]).toBe(Buffer.from(hashOf("2"), "hex").toString("base64"));
    expect(String(answers[1]!["url"])).toContain("x-amz-checksum-sha256");
    expect(String(answers[2]!["reason"])).toMatch(/no-cloud/);
    // One no-cloud lookup answers the whole batch, and nothing reads records by key.
    expect(db.calls(NO_CLOUD_LABELS)).toHaveLength(1);
    expect(db.calls(/from "common_data"\."records" where "object_storage_key"/)).toHaveLength(0);

    const line = log.mock.calls
      .map((c) => String(c[0]))
      .find((text) => text.includes('"upload-batch"'));
    log.mockRestore();
    expect(JSON.parse(line!)).toMatchObject({
      event: "upload-batch",
      appId: "app1",
      items: 5,
      answered: { present: 1, signed: 1, refused: 1, error: 1, absent: 1 },
      bytesSigned: 20,
      report: { state: "running", queue: { fast: 1, full: 4, blocked: 0 } },
    });
  });

  it("answers a key it found present from memory on the next batch", async () => {
    const key = keyOf("6");
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    s3Mock.on(HeadObjectCommand).resolves({});
    const ask = () =>
      handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign-batch",
          body: { items: [{ key }] },
        }),
        context,
      );
    expect((bodyOf(await ask()) as { answers: Array<{ status: string }> }).answers[0]!.status).toBe(
      "present",
    );
    s3Mock.reset();
    expect((bodyOf(await ask()) as { answers: Array<{ status: string }> }).answers[0]!.status).toBe(
      "present",
    );
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it("refuses a batch it cannot read whole", async () => {
    setDbFactory(fakeDsqlWithGrants([{ type_id: "image", access: "readwrite" }]));
    const tooMany = Array.from({ length: 33 }, (_, i) => ({ key: `${keyOf("7")}-${i}` }));
    for (const items of [
      [],
      tooMany,
      [{ key: keyOf("8") }, { key: keyOf("8") }],
      [{}],
      [{ key: keyOf("9"), sign: true }],
    ]) {
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/presign-batch",
          body: { items },
        }),
        context,
      );
      expect(res.statusCode, JSON.stringify(items).slice(0, 80)).toBe(400);
    }
  });
});

describe("the common-plane query routes", () => {
  const IMAGE_METADATA_SELECT = /from "common_data"\."record_image_metadata"/;
  const LABELS_SELECT = /from "common_data"\."record_labels" where/;

  it("puts the caller's readable types inside the metadata access path", async () => {
    const db = fakeDsqlWithGrants([
      { type_id: "image/jpeg", access: "read" },
      { type_id: "image/png", access: "read" },
      // A grant in another category, which must not widen the image query.
      { type_id: "video/mp4", access: "read" },
    ]).on(IMAGE_METADATA_SELECT, [
      { record_id: "rec-1", width: 4032, captured_at: "2026-09-01 12:00:00" },
    ]);
    setDbFactory(db);

    const res = await handler(
      signedEvent({
        appId: "mq1",
        method: "GET",
        subPath: "/data/metadata/image",
        query: { order: "captured_at.desc", limit: "10" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as { rows: Array<Record<string, unknown>> };
    // Postgres renders a `timestamp` as `2026-09-01 12:00:00`; one query must
    // not answer in two spellings depending on the engine behind it.
    expect(body.rows[0]).toMatchObject({
      record_id: "rec-1",
      captured_at: "2026-09-01T12:00:00.000Z",
    });

    const issued = db.calls(IMAGE_METADATA_SELECT)[0]!;
    expect(issued.values).toContain("image/jpeg");
    expect(issued.values).toContain("image/png");
    expect(issued.values).not.toContain("video/mp4");
    expect(issued.text).toContain('"record_type" in');
    // The metadata tables carry `deleted_at` too now, and this route is the one
    // read that cannot see whether its record is gone — so the predicate is the
    // only thing keeping a deleted record's dimensions out of the answer. It used
    // to be a hard delete standing in for exactly this.
    expect(issued.text).toContain('"deleted_at" is null');
  });

  it("403s a category the caller holds no type in, without querying", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "mq2", method: "GET", subPath: "/data/metadata/video" }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(db.calls(/record_video_metadata/)).toHaveLength(0);
  });

  it("400s a predicate the metadata schema does not declare", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "mq3",
        method: "GET",
        subPath: "/data/metadata/image",
        query: { where: JSON.stringify({ record_type: "image/jpeg" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(String(bodyOf(res).error)).toContain("record_type");
    expect(db.calls(IMAGE_METADATA_SELECT)).toHaveLength(0);
  });

  it("requires app_id and key on the label route", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "lq1",
        method: "GET",
        subPath: "/data/labels",
        query: { where: JSON.stringify({ app_id: "photos" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(db.calls(LABELS_SELECT)).toHaveLength(0);
  });

  // Both routes once returned the query un-awaited from inside the handler's
  // `try`. The `finally` closed the client mid-query, the rejection reached
  // Node with no handler attached, and Lambda killed the worker (STA-79).
  it.each<{ subPath: string; query: Record<string, string>; select: RegExp }>([
    { subPath: "/data/metadata/image", query: {}, select: IMAGE_METADATA_SELECT },
    {
      subPath: "/data/labels",
      query: { where: JSON.stringify({ app_id: "photos", key: "album" }) },
      select: LABELS_SELECT,
    },
  ])(
    "finishes the $subPath query before closing its client",
    async ({ subPath, query, select }) => {
      const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }])
        .on(select, [])
        .terminateInFlightOnEnd();
      setDbFactory(db);
      const res = await handler(
        signedEvent({ appId: "sq-close", method: "GET", subPath, query }),
        context,
      );
      expect(res.statusCode).toBe(200);
      expect(db.calls(select)).toHaveLength(1);
    },
  );

  it("gates a label query on the labelled record's type", async () => {
    const db = fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "read" }]).on(LABELS_SELECT, [
      {
        record_id: "rec-1",
        app_id: "photos",
        key: "album",
        value: "trip",
        record_type: "image/jpeg",
        created_at: TEST_HLC_FOR_LABELS,
        updated_at: TEST_HLC_FOR_LABELS,
        node_id: "test",
      },
    ]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "lq2",
        method: "GET",
        subPath: "/data/labels",
        query: { where: JSON.stringify({ app_id: "photos", key: "album" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const issued = db.calls(LABELS_SELECT)[0]!;
    expect(issued.text).toContain('"record_type" in');
    expect(issued.text).toContain('"deleted_at" is null');
    expect(issued.values).toContain("image/jpeg");
    // The tiebreaker is the index's residual order, not the literal primary
    // key: `app_id` and `key` are pinned, so `(value, record_id)` is both a
    // total order and the order the reverse index already produces.
    expect(issued.text).toContain('order by ("value" is null) asc, "value" asc');
  });

  it("omits the grant predicate entirely for the User-Data-Owner", async () => {
    // Drive's authorization is by app id and cannot be written as a finite set
    // of types, so an `IN` list would be a narrower rule wearing the same
    // clothes.
    const db = fakeDsqlWithGrants([]).on(IMAGE_METADATA_SELECT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "starkeep-drive",
        method: "GET",
        subPath: "/data/metadata/image",
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(db.calls(IMAGE_METADATA_SELECT)[0]!.text).not.toContain('"record_type" in');
  });
});

/**
 * `/data/records` on the one parser.
 *
 * The equivalence between the old parameter set and the grammar is asserted
 * over real HTTP in `apps/local-data-server/__tests__/records-grammar.test.ts`,
 * against a real database. What is only assertable here is the SQL this handler
 * emits — the page size it defaults to, the predicate it binds, and the join it
 * builds for an ordering that is not a column.
 */
describe("the query grammar on /data/records", () => {
  const grants = [{ type_id: "image/jpeg", access: "readwrite" as const }];
  /** The capture-ordered shape, which joins the metadata table of each granted media category. */
  const RECORDS_CAPTURE_ORDER =
    /from "common_data"\."records" left join "common_data"\."record_image_metadata"/;
  const RECORDS_COUNT = /select count\(\*\).*from "common_data"\."records"/;

  it("keeps this handler's own page size rather than taking the grammar's", async () => {
    // 50, not the grammar's 30. The compiler asks for one row more than the
    // page so a full page is distinguishable from a complete result, which is
    // why the bound value is 51.
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({ appId: "rg1", method: "GET", subPath: "/data/records" }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(db.calls(RECORDS_SELECT)[0]!.values).toContain(51);
  });

  it("binds a grammar predicate beside the grant rather than instead of it", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "rg2",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ parent_id: "rec-parent" }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const call = db.calls(RECORDS_SELECT)[0]!;
    expect(call.text).toContain('"parent_id"');
    expect(call.values).toContain("rec-parent");
    // The caller can only ever narrow what it may already read.
    expect(call.values).toContain("image/jpeg");
  });

  it("compiles a null predicate as IS NULL rather than as = null", async () => {
    // `= NULL` is never true in SQL, and the parameter set's `parentId=none`
    // meant `IS NULL`. One predicate compiler serves both spellings so the two
    // cannot drift.
    const db = fakeDsqlWithGrants(grants).on(RECORDS_SELECT, []);
    setDbFactory(db);
    await handler(
      signedEvent({
        appId: "rg3",
        method: "GET",
        subPath: "/data/records",
        query: { where: JSON.stringify({ parent_id: null }) },
      }),
      context,
    );
    expect(db.calls(RECORDS_SELECT)[0]!.text).toMatch(/"parent_id" is null/);
  });

  it("joins the metadata tables for a capture-ordered page", async () => {
    // The ordering key is not a column of `common_data.records`, and this is the
    // join `record-queries.ts` builds to answer it.
    const db = fakeDsqlWithGrants([...grants, { type_id: "video/mp4", access: "read" }]).on(
      RECORDS_CAPTURE_ORDER,
      [],
    );
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "rg4",
        method: "GET",
        subPath: "/data/records",
        query: { order: "captured_at.desc" },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const text = db.calls(RECORDS_CAPTURE_ORDER)[0]!.text;
    expect(text).toContain('"common_data"."record_video_metadata"');
    expect(text).toContain("coalesce");
    // Nulls last on both engines, spelled as a leading boolean rather than as
    // `NULLS LAST` — see `query-cursor.ts`.
    expect(text).toMatch(/order by \(coalesce\(.*\) is null\) asc/);
  });

  it("cuts the adapter's keyset cursor, not a bare record id", async () => {
    // This handler used to answer `records[last].id` whatever the ordering,
    // which is a continuation of `id asc` and of nothing else. A page ordered
    // by capture time and continued with `id > <cursor>` is an arbitrary
    // subset of the library rather than its next page.
    const rows = Array.from({ length: 51 }, (_, i) =>
      recordRow({ id: `rec-${String(i).padStart(2, "0")}`, type: "image/jpeg" }),
    );
    const db = fakeDsqlWithGrants(grants).on(RECORDS_CAPTURE_ORDER, rows);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "rg5",
        method: "GET",
        subPath: "/data/records",
        query: { order: "captured_at.desc" },
      }),
      context,
    );
    const body = bodyOf(res) as { hasMore: boolean; nextCursor: string };
    expect(body.hasMore).toBe(true);
    expect(body.nextCursor).not.toBe("rec-49");
    // An opaque token carrying the ordering it was cut under. The tiebreaker
    // runs ascending because the parser completes every ordering with the
    // table's primary key ascending, and `orderingFor` adopts that rather than
    // appending a second `id` of its own.
    expect(JSON.parse(Buffer.from(body.nextCursor, "base64url").toString())).toEqual([
      "capturedAt:desc,id:asc",
      [[1, null]],
      "rec-49",
    ]);
  });

  it("answers a count over the readable library without paging through it", async () => {
    const db = fakeDsqlWithGrants(grants).on(RECORDS_COUNT, [{ total: 12 }]);
    setDbFactory(db);
    const res = await handler(
      signedEvent({
        appId: "rg6",
        method: "GET",
        subPath: "/data/records",
        query: { aggregate: JSON.stringify({ total: { fn: "count" } }) },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ groups: [{ total: 12 }], truncated: false });
    // Counted over exactly the rows the caller may read.
    expect(db.calls(RECORDS_COUNT)[0]!.values).toContain("image/jpeg");
  });
});

// A device sends a large file as fixed-size parts. The broker starts the
// upload, presigns each part with its own SHA-256 pinned, and completes it.
// The uploader holds the upload id: nothing here lists uploads, because that
// permission cannot be scoped to one user's keys.
// Every blob-write entry point refuses a key a `starkeep/no-cloud` record
// names, and writes nothing to S3. The single presign and the presign batch
// are covered with their routes above; these are the other three.
describe("the no-cloud refusal on the other blob-write routes", () => {
  const partChecksum = Buffer.from("1".repeat(64), "hex").toString("base64");

  /** A store where the record `rec-nc`, of `type`, carries the label and names `key`. */
  function markedAt(key: string, type: string) {
    return fakeDsqlWithGrants([{ type_id: type.split("/")[0]!, access: "readwrite" }])
      .on(NO_CLOUD_LABELS, [noCloudLabelRow("rec-nc")])
      .on(RECORDS_BY_IDS, [recordRow({ id: "rec-nc", type, object_storage_key: key })]);
  }

  it("refuses a direct upload of bytes a marked record names", async () => {
    const body = "no-cloud bytes";
    // The route hashes the body it receives, which is the JSON string.
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    setDbFactory(markedAt(dataRecordObjectKey(TEST_USER_ID, "image/jpeg", hash), "image/jpeg"));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/data/files",
        body,
        query: { type: "image/jpeg" },
      }),
      context,
    );
    expect(res.statusCode, res.body).toBe(403);
    expect(String(bodyOf(res)["error"])).toMatch(/no-cloud/);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it("refuses to start a multipart upload for a marked key", async () => {
    const key = `common-data/test-user/video/dd/${"d".repeat(64)}`;
    setDbFactory(markedAt(key, "video/mp4"));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/presign",
        body: { key, parts: [{ partNumber: 1, checksumSha256: partChecksum }] },
      }),
      context,
    );
    expect(res.statusCode, res.body).toBe(403);
    expect(String(bodyOf(res)["error"])).toMatch(/no-cloud/);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it("refuses to complete a multipart upload for a marked key", async () => {
    const key = `common-data/test-user/video/dd/${"d".repeat(64)}`;
    setDbFactory(markedAt(key, "video/mp4"));
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/complete",
        body: {
          key,
          uploadId: "UP-1",
          parts: [{ partNumber: 1, etag: '"e1"', checksumSha256: partChecksum }],
        },
      }),
      context,
    );
    expect(res.statusCode, res.body).toBe(403);
    expect(String(bodyOf(res)["error"])).toMatch(/no-cloud/);
    expect(s3Mock.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
  });
});

describe("multipart upload routes", () => {
  const hash = "d".repeat(64);
  const commonDataKey = `common-data/test-user/video/dd/${hash}`;
  const partChecksum = (c: string) => Buffer.from(c.repeat(64), "hex").toString("base64");
  const grantVideo = () =>
    setDbFactory(fakeDsqlWithGrants([{ type_id: "video", access: "readwrite" }]));

  it("starts an upload when the caller holds none, and pins each part's checksum", async () => {
    grantVideo();
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "UP-1" });
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/presign",
        body: {
          key: commonDataKey,
          contentType: "video/mp4",
          parts: [
            { partNumber: 1, checksumSha256: partChecksum("1") },
            { partNumber: 2, checksumSha256: partChecksum("2") },
          ],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res) as {
      uploadId: string;
      parts: Array<{ partNumber: number; url: string }>;
    };
    expect(body.uploadId).toBe("UP-1");
    const create = s3Mock.commandCalls(CreateMultipartUploadCommand)[0]!.args[0].input;
    expect(create).toMatchObject({
      Key: commonDataKey,
      ChecksumAlgorithm: "SHA256",
      ContentType: "video/mp4",
    });
    // Class and tags are the broker's decision, fixed on the upload.
    expect(create.StorageClass).toBeDefined();
    expect(body.parts.map((p) => p.partNumber)).toEqual([1, 2]);
    for (const part of body.parts) {
      const url = new URL(part.url);
      expect(url.searchParams.get("uploadId")).toBe("UP-1");
      expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain("x-amz-checksum-sha256");
    }
  });

  it("presigns against a held upload id without starting another", async () => {
    grantVideo();
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/presign",
        body: {
          key: commonDataKey,
          uploadId: "UP-held",
          parts: [{ partNumber: 7, checksumSha256: partChecksum("7") }],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)["uploadId"]).toBe("UP-held");
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it("applies the single PUT's key checks", async () => {
    grantVideo();
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/presign",
        body: {
          key: `common-data/someone-else/video/dd/${hash}`,
          parts: [{ partNumber: 1, checksumSha256: partChecksum("1") }],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it("refuses a part list it cannot pin", async () => {
    for (const parts of [
      [],
      [{ partNumber: 0, checksumSha256: partChecksum("1") }],
      [{ partNumber: 1, checksumSha256: "1".repeat(64) }],
      [
        { partNumber: 1, checksumSha256: partChecksum("1") },
        { partNumber: 1, checksumSha256: partChecksum("2") },
      ],
    ]) {
      grantVideo();
      const res = await handler(
        signedEvent({
          appId: "app1",
          method: "POST",
          subPath: "/files/multipart/presign",
          body: { key: commonDataKey, parts },
        }),
        context,
      );
      expect(res.statusCode, JSON.stringify(parts)).toBe(400);
    }
  });

  it("completes with every part's ETag and checksum", async () => {
    grantVideo();
    s3Mock.on(CompleteMultipartUploadCommand).resolves({});
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/complete",
        body: {
          key: commonDataKey,
          uploadId: "UP-1",
          parts: [
            { partNumber: 2, etag: '"e2"', checksumSha256: partChecksum("2") },
            { partNumber: 1, etag: '"e1"', checksumSha256: partChecksum("1") },
          ],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const input = s3Mock.commandCalls(CompleteMultipartUploadCommand)[0]!.args[0].input;
    expect(input.MultipartUpload?.Parts?.map((p) => p.PartNumber)).toEqual([1, 2]);
  });

  it("refuses a gapped part list, whose composite no node could recompute", async () => {
    grantVideo();
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/complete",
        body: {
          key: commonDataKey,
          uploadId: "UP-1",
          parts: [
            { partNumber: 1, etag: '"e1"', checksumSha256: partChecksum("1") },
            { partNumber: 3, etag: '"e3"', checksumSha256: partChecksum("3") },
          ],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(400);
    expect(s3Mock.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
  });

  it("answers 409 with S3's reason when the upload must start over", async () => {
    grantVideo();
    s3Mock
      .on(CompleteMultipartUploadCommand)
      .rejects(
        Object.assign(new Error("The specified upload does not exist"), { name: "NoSuchUpload" }),
      );
    const res = await handler(
      signedEvent({
        appId: "app1",
        method: "POST",
        subPath: "/files/multipart/complete",
        body: {
          key: commonDataKey,
          uploadId: "UP-gone",
          parts: [{ partNumber: 1, etag: '"e1"', checksumSha256: partChecksum("1") }],
        },
      }),
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res)["code"]).toBe("NoSuchUpload");
  });
});
