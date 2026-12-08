/**
 * The broker's cached app sessions after the app's role is recreated
 * (STA-305, CLOUD-RUN-100).
 *
 * An uninstall deletes an app's IAM role, and a later install creates it
 * again under the same name with a new principal id. The old role's sessions
 * stop working at once, but a warm instance caches each session for about 14
 * minutes. These tests drive the real DSQL client factory through the health
 * route, over a stand-in `pg` client and a stand-in DSQL signer whose token
 * names the session that signed it, so the stand-in database can refuse the
 * old role's sessions the way DSQL does.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { S3Client, HeadBucketCommand } from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { installUserTokenFixture } from "./user-token.js";

/** The stand-in database's state: which sessions it refuses, and how. */
const db = vi.hoisted(() => ({
  /** Session tokens whose connections the database refuses as invalid. */
  refusedSessions: new Set<string>(),
  /** An error every connect meets, whatever the session. */
  connectError: null as Error | null,
  /** The session token of each connect attempt, in order. */
  connects: [] as string[],
  /** The session token each HeadBucket call signed with, read at the call. */
  s3Sessions: [] as string[],
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    constructor(private readonly options: { credentials: { sessionToken: string } }) {}
    getDbConnectAuthToken(): Promise<string> {
      return Promise.resolve(`dsql-token-for:${this.options.credentials.sessionToken}`);
    }
  },
}));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class StandInClient {
    private readonly session: string;
    constructor(options: { password: string }) {
      this.session = options.password.replace(/^dsql-token-for:/, "");
    }
    on(): this {
      return this;
    }
    connect(): Promise<void> {
      db.connects.push(this.session);
      if (db.connectError) return Promise.reject(db.connectError);
      if (db.refusedSessions.has(this.session)) {
        // The shape DSQL gave on sktest95 for a session of a deleted role.
        const err = Object.assign(new Error("unable to accept connection, access denied"), {
          code: "28000",
          hint: "The security token included in the request is invalid.",
        });
        return Promise.reject(err);
      }
      return Promise.resolve();
    }
    query(): Promise<{ rows: unknown[] }> {
      return Promise.resolve({ rows: [{ "?column?": 1 }] });
    }
    end(): Promise<void> {
      return Promise.resolve();
    }
  }
  const pg = { ...actual.default, Client: StandInClient };
  return { ...actual, default: pg, Client: StandInClient };
});

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);

const ACCOUNT_ID = "123456789012";
const context: LambdaContext = {
  invokedFunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:teststack-cds`,
};

let handler: (typeof import("../src/api-handler.js"))["handler"];
let userToken = "";

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "dsql.test.localdomain";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ token: userToken } = await installUserTokenFixture());
  ({ handler } = await import("../src/api-handler.js"));
});

beforeEach(() => {
  ssmMock.reset();
  stsMock.reset();
  s3Mock.reset();
  s3Mock.on(HeadBucketCommand).callsFake(async (_input, getClient: () => S3Client) => {
    const identity = await getClient().config.credentials();
    db.s3Sessions.push(identity.sessionToken ?? "");
    return {};
  });
  db.refusedSessions.clear();
  db.connectError = null;
  db.connects.length = 0;
  db.s3Sessions.length = 0;
});

/** Each AssumeRole answers the next session in `tokens`. */
function scriptSessions(...tokens: string[]) {
  let chain = stsMock.on(AssumeRoleCommand);
  for (const token of tokens) {
    chain = chain.resolvesOnce({
      Credentials: {
        AccessKeyId: `AKIA-${token}`,
        SecretAccessKey: `secret-${token}`,
        SessionToken: token,
        Expiration: new Date(Date.now() + 900_000),
      },
    });
  }
}

/** A signed health request for `appId`, the route that connects as the app's role. */
function healthEvent(appId: string): APIGatewayEvent {
  const hmacSecret = `secret-${appId}`;
  ssmMock
    .on(GetParameterCommand, { Name: `/teststack/app-creds/${appId}`, WithDecryption: true })
    .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret }) } });
  const headers = signRequest({ appId, hmacSecret, method: "GET", path: "/health" });
  return {
    rawPath: `/apps/${appId}/health`,
    requestContext: { http: { method: "GET" } },
    headers: { "X-Starkeep-User-Token": userToken, ...headers },
  };
}

describe("a cached app session that the database refuses (STA-305)", () => {
  it("assumes the app's role again when the database refuses the cached session's token (CLOUD-RUN-100)", async () => {
    scriptSessions("old-role-session", "new-role-session");
    const event = healthEvent("app-recreated");

    const first = await handler(event, context);
    expect(first.statusCode).toBe(200);

    // The app was uninstalled and installed again: its role has a new
    // principal id, and the database refuses the old role's sessions.
    db.refusedSessions.add("old-role-session");

    const second = await handler(event, context);
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body)).toMatchObject({ status: "ok", db: true });
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(db.connects).toEqual(["old-role-session", "old-role-session", "new-role-session"]);

    // The next request reuses the new session from the cache.
    const third = await handler(event, context);
    expect(third.statusCode).toBe(200);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(db.connects.at(-1)).toBe("new-role-session");
  });

  it("signs the request's storage calls with the new session (CLOUD-RUN-100)", async () => {
    scriptSessions("old-storage-session", "new-storage-session");
    const event = healthEvent("app-recreated-storage");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.refusedSessions.add("old-storage-session");
    expect((await handler(event, context)).statusCode).toBe(200);

    expect(db.s3Sessions).toEqual(["old-storage-session", "new-storage-session"]);
  });

  it("keeps the cached session after a connect error without the token signature", async () => {
    scriptSessions("kept-session", "unused-session");
    const event = healthEvent("app-unreachable-db");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.connectError = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    expect((await handler(event, context)).statusCode).toBe(500);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
    expect(db.connects).toEqual(["kept-session", "kept-session"]);
  });
});
