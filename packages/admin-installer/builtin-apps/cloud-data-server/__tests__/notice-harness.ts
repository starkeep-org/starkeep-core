/**
 * The harness of the change notice tests (STA-353): the exported handler
 * against the scripted DSQL fake, as in `routes-db.test.ts`, with every
 * request signed by the app's server for the fixture's user, and IoT's data
 * plane mocked so a test reads each publish.
 */
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { IoTDataPlaneClient, PublishCommand } from "@aws-sdk/client-iot-data-plane";
import { signRequest } from "@starkeep/app-client";
import { utf8Decode } from "@starkeep/protocol-primitives";
import { installUserTokenFixture } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import type { FakeDsql } from "./fake-dsql.js";

export const iotMock = mockClient(IoTDataPlaneClient);

export const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

/** What the program sets on a deployment that sends notices. */
export const PUSH_ENV = {
  STARKEEP_PUSH_ENDPOINT: "abc123-ats.iot.us-east-1.amazonaws.com",
  STARKEEP_PUSH_AUTHORIZER: "teststack-push",
  STARKEEP_PUSH_TICKET_KEY: "k".repeat(64),
};

type HandlerModule = typeof import("../src/api-handler.js");

/**
 * Registers the suite's hooks and returns the handler and the database seam,
 * each read after `beforeAll` ran.
 */
export function useNoticeHarness(): {
  handler: () => HandlerModule["handler"];
  setDbFactory: (db: FakeDsql | null) => void;
} {
  const ssmMock = mockClient(SSMClient);
  const stsMock = mockClient(STSClient);
  let mod: HandlerModule | undefined;
  beforeAll(async () => {
    process.env.STACK_PREFIX = "teststack";
    process.env.AURORA_ENDPOINT = "aurora.invalid";
    process.env.S3_BUCKET = "fake-bucket";
    process.env.AWS_REGION = "us-east-1";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ({ token: userToken } = await installUserTokenFixture());
    mod = await import("../src/api-handler.js");
  });
  afterAll(() => {
    mod?.__setDatabaseClientFactoryForTests(null);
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
  return {
    handler: () => mod!.handler,
    setDbFactory: (db) => mod!.__setDatabaseClientFactoryForTests(db),
  };
}

let userToken = "";

/** A request from the app's own server for the fixture's signed-in user. */
export function signedEvent(args: {
  appId: string;
  method: string;
  subPath: string;
  body?: unknown;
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
  };
}

/** One publish: its topic, its decoded body, and the SQL that ran before it. */
export interface SentNotice {
  topic: string;
  body: Record<string, unknown>;
  sqlBefore: string[];
}

/** Records every publish from now on. */
export function recordPublishes(db: FakeDsql): SentNotice[] {
  const sent: SentNotice[] = [];
  iotMock.on(PublishCommand).callsFake(async (input: { topic: string; payload: Uint8Array }) => {
    sent.push({
      topic: input.topic,
      body: JSON.parse(utf8Decode(input.payload)) as Record<string, unknown>,
      sqlBefore: db.log.map((q) => q.text),
    });
    return {};
  });
  return sent;
}

/** The scripted namespace of an app `appId` with one table, `notes`. */
export function notesNamespace(appId: string): Record<string, unknown> {
  return {
    app_id: appId,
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
}

export const NS_SELECT = /from "platform"\."app_syncable_namespaces"/;
