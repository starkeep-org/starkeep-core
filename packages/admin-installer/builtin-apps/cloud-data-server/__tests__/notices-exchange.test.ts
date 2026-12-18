/**
 * The exchange's change notice (STA-353, requirements R5, R6 and R10): an
 * exchange that applied rows publishes one notice for its channel after the
 * rows committed, an exchange that applied nothing publishes none, and a
 * failed publish leaves the exchange's answer as it is.
 *
 * Same harness as `routes-db.test.ts`: the handler runs against the scripted
 * DSQL fake, and IoT's data plane is mocked with aws-sdk-client-mock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { IoTDataPlaneClient, PublishCommand } from "@aws-sdk/client-iot-data-plane";
import { signRequest } from "@starkeep/app-client";
import { dataRecordObjectKey, serializeHLC, utf8Decode } from "@starkeep/protocol-primitives";
import { installUserTokenFixture, TEST_USER_ID } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { fakeDsqlWithGrants, recordRow, type FakeDsql } from "./fake-dsql.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const iotMock = mockClient(IoTDataPlaneClient);

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

const PUSH_ENV = {
  STARKEEP_PUSH_ENDPOINT: "abc123-ats.iot.us-east-1.amazonaws.com",
  STARKEEP_PUSH_AUTHORIZER: "teststack-push",
  STARKEEP_PUSH_TICKET_KEY: "k".repeat(64),
};

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];

let userToken = "";
beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ token: userToken } = await installUserTokenFixture());
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
});

afterAll(() => {
  setDbFactory(null);
  for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
});

beforeEach(() => {
  ssmMock.reset();
  stsMock.reset();
  iotMock.reset();
  Object.assign(process.env, PUSH_ENV);
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name?: string }) => {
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

function exchange(appId: string, body: unknown): Promise<{ statusCode: number; body: string }> {
  const bodyStr = JSON.stringify(body);
  const headers = signRequest({
    appId,
    hmacSecret: `secret-${appId}`,
    method: "POST",
    path: "/sync/exchange",
    body: bodyStr,
  });
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}/sync/exchange`,
    requestContext: { http: { method: "POST" } },
    headers: { ...SYNC_HEADERS, ...headers, "X-Starkeep-User-Token": userToken },
    body: bodyStr,
  };
  return handler(event, context);
}

const RECORDS_SELECT = /select \* from "common_data"\."records"/;
const RECORDS_INSERT = /insert into "common_data"\."records"/;
const RECORDS_BY_ID = /from "common_data"\."records" where "id" =/;
const RECORDS_NODE_WATERMARKS =
  /select "node_id", max\("updated_at"\).*from "common_data"\."node_watermarks_records" /;
const VALID_HASH = "b".repeat(64);

function record(id: string, nodeId: string, wallTime: number) {
  const hlc = { wallTime, counter: 0, nodeId };
  return {
    id,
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
}

/** A Drive store that holds none of the pushed records and applies each. */
function applyingStore(): FakeDsql {
  const db = fakeDsqlWithGrants()
    .on(RECORDS_BY_ID, [])
    // The guarded upsert returns the id of a row it wrote.
    .on(RECORDS_INSERT, (q) => [{ id: q.values[0] }])
    .on(RECORDS_SELECT, [])
    .on(RECORDS_NODE_WATERMARKS, []);
  setDbFactory(db);
  return db;
}

const NS_SELECT = /from "platform"\."app_syncable_namespaces"/;
const NOTES_INSERT = /insert into "app_data"\."notesapp__notes"/;
const notesNamespace = {
  app_id: "notesapp",
  tables_json: JSON.stringify([
    {
      name: "notes",
      pkColumns: ["id"],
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

/** A store for the app `notesapp`, whose inserts answer with `written`. */
function appStore(written: (q: { values: unknown[] }) => Record<string, unknown>[]): FakeDsql {
  const db = fakeDsqlWithGrants().on(NS_SELECT, [notesNamespace]).on(NOTES_INSERT, written);
  setDbFactory(db);
  return db;
}

function appRow(id: string, nodeId: string, wallTime: number) {
  const timestamp = { wallTime, counter: 0, nodeId };
  return {
    timestamp,
    appId: "notesapp",
    table: "notes",
    op: "insert",
    row: {
      id,
      text: "hi",
      updated_at: serializeHLC(timestamp),
      node_id: nodeId,
      deleted_at: null,
    },
  };
}

/** Each publish: its topic, its decoded body, and the SQL run before it. */
function recordPublishes(db: FakeDsql) {
  const sent: Array<{ topic: string; body: unknown; sqlBefore: string[] }> = [];
  iotMock.on(PublishCommand).callsFake(async (input: { topic: string; payload: Uint8Array }) => {
    sent.push({
      topic: input.topic,
      body: JSON.parse(utf8Decode(input.payload)),
      sqlBefore: db.log.map((q) => q.text),
    });
    return {};
  });
  return sent;
}

describe("the exchange's rows notice", () => {
  it("publishes one notice for Drive's channel after the applied rows committed (R5, R6)", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000), record("r2", "laptop", 2_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([
      {
        topic: `starkeep/teststack/lib/${TEST_USER_ID}/ch/starkeep-drive`,
        body: {
          v: 1,
          kind: "rows",
          hlc: serializeHLC({ wallTime: 2_000, counter: 0, nodeId: "laptop" }),
          origin: "laptop",
        },
        sqlBefore: expect.any(Array),
      },
    ]);
    // Both inserts ran, and so did the exchange's reads after them, before
    // the publish started: the notice follows the answer.
    expect(sent[0]!.sqlBefore.filter((sql) => RECORDS_INSERT.test(sql))).toHaveLength(2);
    expect(sent[0]!.sqlBefore).toEqual(db.log.map((q) => q.text));
  });

  it("publishes one notice for an app's channel for the app rows that changed (R6)", async () => {
    const db = appStore((q) => (q.values.includes("n2") ? [] : [{ written: 1 }]));
    const sent = recordPublishes(db);
    const res = await exchange("notesapp", {
      watermarks: {},
      appSyncableRows: [appRow("n1", "laptop", 3_000), appRow("n2", "phone", 4_000)],
    });
    expect(res.statusCode).toBe(200);
    // n2 lost last-writer-wins, so only n1 counts: its stamp and its author.
    expect(sent.map(({ topic, body }) => ({ topic, body }))).toEqual([
      {
        topic: `starkeep/teststack/lib/${TEST_USER_ID}/ch/notesapp`,
        body: {
          v: 1,
          kind: "rows",
          hlc: serializeHLC({ wallTime: 3_000, counter: 0, nodeId: "laptop" }),
          origin: "laptop",
        },
      },
    ]);
  });

  it("publishes nothing when no pushed app row changed the table (R6)", async () => {
    const db = appStore(() => []);
    const sent = recordPublishes(db);
    const res = await exchange("notesapp", {
      watermarks: {},
      appSyncableRows: [appRow("n1", "laptop", 3_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(NOTES_INSERT)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("publishes nothing for an exchange that applied nothing (R6)", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", { watermarks: {} });
    expect(res.statusCode).toBe(200);
    expect(sent).toEqual([]);
  });

  it("publishes nothing for rows the cloud already holds (R6)", async () => {
    const held = record("r1", "laptop", 5_000);
    const db = fakeDsqlWithGrants()
      .on(RECORDS_BY_ID, [
        recordRow({
          id: held.id,
          type: held.type,
          created_at: serializeHLC(held.createdAt),
          updated_at: serializeHLC(held.updatedAt),
        }),
      ])
      .on(RECORDS_SELECT, [])
      .on(RECORDS_NODE_WATERMARKS, []);
    setDbFactory(db);
    const sent = recordPublishes(db);
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it("publishes nothing on a cloud that offers no notices", async () => {
    const db = applyingStore();
    const sent = recordPublishes(db);
    delete process.env.STARKEEP_PUSH_ENDPOINT;
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(db.calls(RECORDS_INSERT)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("answers the exchange as usual when the publish fails, and logs once (R10)", async () => {
    applyingStore();
    iotMock.on(PublishCommand).rejects(new Error("ServiceUnavailableException"));
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    const res = await exchange("starkeep-drive", {
      watermarks: {},
      records: [record("r1", "laptop", 1_000)],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ records: [], hasMore: false });
    const lines = warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes("push-publish-failed"));
    expect(lines).toHaveLength(1);
  });
});
