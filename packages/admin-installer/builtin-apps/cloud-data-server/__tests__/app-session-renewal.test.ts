/**
 * The broker's cached app sessions after the app's role is recreated
 * (STA-305, CLOUD-RUN-100).
 *
 * An uninstall deletes an app's IAM role, and a later install creates it
 * again under the same name with a new principal id. The old role's sessions
 * stop working at once, but a warm instance caches each session for about 14
 * minutes. These tests drive the real DSQL client factory through the health
 * route and a data route, over a stand-in `pg` client and a stand-in DSQL
 * signer whose token names the session that signed it, so the stand-in
 * database can refuse the old role's sessions the way DSQL does.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import { sharedTableInfo } from "@starkeep/common-data-api";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { installUserTokenFixture } from "./user-token.js";
import { fakeDsqlWithGrants } from "./fake-dsql.js";

/** The stand-in database's state: which sessions it refuses, and how. */
const db = vi.hoisted(() => ({
  /** Session tokens whose connections the database refuses as invalid. */
  refusedSessions: new Set<string>(),
  /** An error every connect meets, whatever the session. */
  connectError: null as Error | null,
  /** The session token of each connect attempt, in order. */
  connects: [] as string[],
  /** The session token each HeadBucket or HeadObject call signed with, read at the call. */
  s3Sessions: [] as string[],
  /** The answers to a data route's statements; null answers every statement with one row. */
  query: null as ((text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>) | null,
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
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> {
      if (db.query) return db.query(text, values);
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
  vi.useRealTimers();
  ssmMock.reset();
  stsMock.reset();
  s3Mock.reset();
  const recordS3Session = async (_input: unknown, getClient: () => S3Client) => {
    const identity = await getClient().config.credentials();
    db.s3Sessions.push(identity.sessionToken ?? "");
    return {};
  };
  s3Mock.on(HeadBucketCommand).callsFake(recordS3Session);
  s3Mock.on(HeadObjectCommand).callsFake(recordS3Session);
  s3Mock.on(DeleteObjectCommand).callsFake(recordS3Session);
  db.refusedSessions.clear();
  db.connectError = null;
  db.connects.length = 0;
  db.s3Sessions.length = 0;
  db.query = null;
});

/** An AssumeRole answer that hands out the session `token`. */
function sessionAnswer(token: string) {
  return {
    Credentials: {
      AccessKeyId: `AKIA-${token}`,
      SecretAccessKey: `secret-${token}`,
      SessionToken: token,
      Expiration: new Date(Date.now() + 900_000),
    },
  };
}

/** Each AssumeRole answers the next session in `tokens`. */
function scriptSessions(...tokens: string[]) {
  let chain = stsMock.on(AssumeRoleCommand);
  for (const token of tokens) chain = chain.resolvesOnce(sessionAnswer(token));
}

/**
 * Each AssumeRole of `appId`'s role answers the next session in `tokens`, and
 * Starkeep Drive's role, which a data route also assumes, gets one session.
 */
function scriptAppSessions(appId: string, ...tokens: string[]) {
  const appRole = `arn:aws:iam::${ACCOUNT_ID}:role/teststack-app-${appId}-role`;
  const remaining = [...tokens];
  stsMock.on(AssumeRoleCommand).callsFake(async (input: { RoleArn?: string }) => {
    if (input.RoleArn !== appRole) return sessionAnswer("drive-session");
    const token = remaining.shift();
    if (!token) throw new Error(`no session left for ${appId}`);
    return sessionAnswer(token);
  });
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

/**
 * A signed record registration for `appId`: a data route, which builds its
 * storage adapter before its first database connect and checks the blob in S3
 * after it.
 */
function registerEvent(appId: string): APIGatewayEvent {
  const hmacSecret = `secret-${appId}`;
  ssmMock
    .on(GetParameterCommand, { Name: `/teststack/app-creds/${appId}`, WithDecryption: true })
    .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret }) } });
  const body = JSON.stringify({
    type: "image/jpeg",
    contentType: "image/jpeg",
    contentHash: "b".repeat(64),
    sizeBytes: 3,
  });
  const headers = signRequest({ appId, hmacSecret, method: "POST", path: "/data/records", body });
  return {
    rawPath: `/apps/${appId}/data/records`,
    requestContext: { http: { method: "POST" } },
    headers: { "X-Starkeep-User-Token": userToken, ...headers },
    body,
  };
}

/** A marked request of `appId`'s server about the shared files of `owner`. */
function filesEvent(
  appId: string,
  owner: string,
  method: "POST" | "DELETE",
  below: string,
  body = "",
): APIGatewayEvent {
  const hmacSecret = `secret-${appId}`;
  ssmMock
    .on(GetParameterCommand, { Name: `/teststack/app-creds/${appId}`, WithDecryption: true })
    .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret }) } });
  const path = `/app-data/sets/${owner}/files${below}`;
  const headers = signRequest({ appId, hmacSecret, method, path, body, appServer: true });
  return {
    rawPath: `/apps/${appId}${path}`,
    requestContext: { http: { method } },
    headers: { "X-Starkeep-User-Token": userToken, ...headers },
    body,
  };
}

const SHARED_FILE = "5b7a4d1e-0000-4000-8000-000000000001";
const [TRIP, GARDEN] = [1, 2].map((n) => `set-00000000-0000-4000-8000-00000000000${n}`) as [
  string,
  string,
];

const GROUP_TABLES = JSON.stringify([
  sharedTableInfo({
    name: "tasks",
    changeBy: "everyone",
    columns: [{ name: "id", type: "text", notNull: true, primaryKey: true }],
  }),
]);

/** The database of an app that keeps one file, in whichever group a request names. */
async function answerWithOneSharedFile(): Promise<void> {
  const sql = await fakeDsqlWithGrants([])
    .on(/^select "shared_files_enabled"/, [{ shared_files_enabled: true }])
    .on(/^select "group_files_enabled"/, [{ group_files_enabled: true }])
    .on(/^select "group_tables_json"/, [{ group_tables_json: GROUP_TABLES }])
    .on(/^select .*"platform"\."app_groups"/s, ({ values }) => [
      { owner_user_id: values[0], can: null },
    ])
    .on(/_starkeep_shared_files"/, [{ user_id: TRIP, id: SHARED_FILE, mime_type: "image/png" }])
    .createClient({ hostname: "dsql.test.localdomain", region: "us-east-1" });
  db.query = (text, values) => sql.query(text, values);
}

/** The session that signs a new link of the shared file. */
async function sessionOfLink(appId: string, owner = "set-everyone"): Promise<string | null> {
  const body = JSON.stringify({ files: [{ id: SHARED_FILE, name: "x.png" }] });
  const res = await handler(filesEvent(appId, owner, "POST", "/links", body), context);
  expect(res.statusCode, res.body).toBe(200);
  const { links } = JSON.parse(res.body) as { links: { url: string }[] };
  return new URL(links[0]!.url).searchParams.get("X-Amz-Security-Token");
}

/** Run `request` to its end, with the connect retry's waits on fake timers. */
async function withoutWaits<T>(request: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = request();
    await vi.advanceTimersByTimeAsync(60_000);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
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

  it("signs a data route's storage calls with the new session, though its adapter was built before the renewal (CLOUD-RUN-100)", async () => {
    scriptAppSessions("app-recreated-data", "old-data-session", "new-data-session");
    const sql = await fakeDsqlWithGrants([{ type_id: "image/jpeg", access: "readwrite" }])
      .on(/insert into "common_data"\."records"/, [])
      .createClient({ hostname: "dsql.test.localdomain", region: "us-east-1" });
    db.query = (text, values) => sql.query(text, values);
    const event = registerEvent("app-recreated-data");
    expect((await handler(event, context)).statusCode).toBe(201);

    db.refusedSessions.add("old-data-session");
    expect((await handler(event, context)).statusCode).toBe(201);

    expect(db.connects).toContain("new-data-session");
    expect(db.s3Sessions).toEqual(["old-data-session", "new-data-session"]);
  });

  it("signs the links of shared files with a new session, too (STA-463)", async () => {
    // The entries and the files of a set have one session each, and only the
    // database refuses a session of the old role.
    const app = "app-recreated-set";
    scriptAppSessions(app, "old-set", "old-files", "new-set", "new-files");
    await answerWithOneSharedFile();
    expect(await sessionOfLink(app)).toBe("old-files");

    db.refusedSessions.add("old-set");
    expect(await sessionOfLink(app)).toBe("new-files");
    // Both new sessions stay in the cache.
    expect(await sessionOfLink(app)).toBe("new-files");
  });

  it("signs them with a new session also when no refusal shows the end of the old role (STA-463)", async () => {
    const app = "app-recreated-quiet";
    scriptAppSessions(app, "old-set", "old-files", "old-files-2", "new-set", "new-files");
    await answerWithOneSharedFile();
    const start = Date.now();
    const after = async (minutes: number) => {
      vi.useFakeTimers({ toFake: ["Date"], now: start + minutes * 60_000 });
      return sessionOfLink(app);
    };
    expect(await after(0)).toBe("old-files");
    expect(await after(9.5)).toBe("old-files-2");
    // The reinstall comes now, and nobody opens the app until the cached session
    // of the entries has ended by itself. The one of the files is younger.
    db.refusedSessions.add("old-set");
    expect(await after(14.5)).toBe("new-files");
    expect(db.connects.filter((session) => session === "new-set")).toHaveLength(1);
  });

  it("signs the links of every group's files with a new session, too (STA-625)", async () => {
    const app = "app-recreated-groups";
    scriptAppSessions(
      app,
      "old-set",
      "old-trip",
      "old-garden",
      "new-set",
      "new-trip",
      "new-garden",
    );
    await answerWithOneSharedFile();
    // Each group has a session of its own, which the cache keeps.
    for (let round = 0; round < 2; round++) {
      expect(await sessionOfLink(app, TRIP)).toBe("old-trip");
      expect(await sessionOfLink(app, GARDEN)).toBe("old-garden");
    }
    db.refusedSessions.add("old-set");
    expect(await sessionOfLink(app, TRIP)).toBe("new-trip");
    // The request for "Trip" renewed the entries, and the session of "Garden" went, too.
    expect(await sessionOfLink(app, GARDEN)).toBe("new-garden");
    expect(await sessionOfLink(app, TRIP)).toBe("new-trip");
  });

  it("deletes leftovers with a new session, too (STA-625)", async () => {
    const app = "app-recreated-leftovers";
    scriptAppSessions(
      app,
      "old-set",
      "old-trip",
      "old-cleanup",
      "new-set",
      "new-trip",
      "new-cleanup",
    );
    await answerWithOneSharedFile();
    // A removal deletes the bytes of the file, and then those of a leftover.
    const removal = async () => {
      db.s3Sessions.length = 0;
      const event = filesEvent(app, TRIP, "DELETE", `/${SHARED_FILE}`);
      expect((await handler(event, context)).statusCode).toBe(200);
      return [...db.s3Sessions];
    };
    expect(await removal()).toEqual(["old-trip", "old-cleanup"]);
    expect(await removal()).toEqual(["old-trip", "old-cleanup"]);
    db.refusedSessions.add("old-set");
    expect(await removal()).toEqual(["new-trip", "new-cleanup"]);
  });

  it("leaves the sessions of another app alone when one app's role is new (STA-625)", async () => {
    await answerWithOneSharedFile();
    scriptAppSessions("app-stays", "stays-set", "stays-trip");
    expect(await sessionOfLink("app-stays", TRIP)).toBe("stays-trip");
    scriptAppSessions("app-goes", "goes-set", "goes-trip");
    expect(await sessionOfLink("app-goes", TRIP)).toBe("goes-trip");
    expect(await sessionOfLink("app-stays", TRIP)).toBe("stays-trip");
  });

  it("assumes the role again at most once per connection, when the new session is refused too", async () => {
    scriptSessions("old-twice-session", "new-twice-session", "third-twice-session");
    const event = healthEvent("app-refused-twice");
    expect((await handler(event, context)).statusCode).toBe(200);

    // The recreated role's sessions are refused too, as when DSQL has not yet
    // propagated the new role: the new session takes the bounded connect retry.
    db.refusedSessions.add("old-twice-session");
    db.refusedSessions.add("new-twice-session");
    expect((await withoutWaits(() => handler(event, context))).statusCode).toBe(500);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(db.connects).toEqual([
      "old-twice-session",
      "old-twice-session",
      ...Array<string>(5).fill("new-twice-session"),
    ]);
  });

  it("waits and assumes the role again when STS denies the renewal while the recreated role's trust propagates (CLOUD-RUN-100)", async () => {
    // Observed on sktest95 (2026-12-08): the renewal's AssumeRole met
    // AccessDenied once, because the recreated role's trust policy had not yet
    // propagated, and the request answered 500.
    const trustNotPropagated = Object.assign(
      new Error(
        `User: arn:aws:sts::${ACCOUNT_ID}:assumed-role/teststack-cloud-data-server-role/x is not ` +
          `authorized to perform: sts:AssumeRole on resource: arn:aws:iam::${ACCOUNT_ID}:role/teststack-app-app-trust-role`,
      ),
      { name: "AccessDenied" },
    );
    stsMock
      .on(AssumeRoleCommand)
      .resolvesOnce(sessionAnswer("old-trust-session"))
      .rejectsOnce(trustNotPropagated)
      .resolvesOnce(sessionAnswer("new-trust-session"));
    const event = healthEvent("app-trust");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.refusedSessions.add("old-trust-session");
    const second = await withoutWaits(() => handler(event, context));
    expect(second.statusCode).toBe(200);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(3);
    expect(db.connects).toEqual(["old-trust-session", "old-trust-session", "new-trust-session"]);
  });

  it("fails the request within the bounded connect wait when STS keeps denying the renewal", async () => {
    const denied = Object.assign(
      new Error(`User: x is not authorized to perform: sts:AssumeRole on resource: y`),
      { name: "AccessDenied" },
    );
    stsMock.on(AssumeRoleCommand).resolvesOnce(sessionAnswer("old-denied-session")).rejects(denied);
    const event = healthEvent("app-trust-denied");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.refusedSessions.add("old-denied-session");
    const waits: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      waits.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    try {
      // The handler answers an AccessDenied from AWS as 403.
      expect((await handler(event, context)).statusCode).toBe(403);
    } finally {
      spy.mockRestore();
    }
    // One assume for the first request, then a renewal on each of the
    // connect's five remaining attempts, with the loop's own backoff between.
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(6);
    expect(db.connects).toEqual(["old-denied-session", "old-denied-session"]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(15_000);
  });

  it("fails the request without a wait when STS refuses the renewal for another reason", async () => {
    const throttled = Object.assign(new Error("Rate exceeded"), { name: "Throttling" });
    stsMock
      .on(AssumeRoleCommand)
      .resolvesOnce(sessionAnswer("old-throttled-session"))
      .rejects(throttled);
    const event = healthEvent("app-trust-throttled");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.refusedSessions.add("old-throttled-session");
    expect((await withoutWaits(() => handler(event, context))).statusCode).toBe(500);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it("keeps the cached session when the database denies access without the token signature", async () => {
    scriptSessions("kept-denied-session", "unused-denied-session");
    const event = healthEvent("app-denied");
    expect((await handler(event, context)).statusCode).toBe(200);

    // A refusal of the role itself, such as a missing database grant.
    db.connectError = Object.assign(new Error("unable to accept connection, access denied"), {
      code: "28000",
    });
    expect((await withoutWaits(() => handler(event, context))).statusCode).toBe(500);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
    expect(db.connects).toEqual([
      "kept-denied-session",
      ...Array<string>(6).fill("kept-denied-session"),
    ]);
  });

  it("keeps the cached session after a connect error without the token signature", async () => {
    scriptSessions("kept-session", "unused-session");
    const event = healthEvent("app-unreachable-db");
    expect((await handler(event, context)).statusCode).toBe(200);

    db.connectError = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    // One new attempt follows the one that did not open (STA-492).
    expect((await handler(event, context)).statusCode).toBe(503);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
    expect(db.connects).toEqual(["kept-session", "kept-session", "kept-session"]);
  });
});

describe("the session of a link to a shared file (STA-463)", () => {
  it.each([
    ["all users", "app-with-links", "set-everyone"],
    ["a group", "app-with-group-links", TRIP],
  ])(
    "outlives the link of a file of %s, which ends with its session",
    async (_whose, app, owner) => {
      // Each session lives 15 minutes, and each link five.
      scriptAppSessions(app, "the-set", "first-files", "second-files");
      await answerWithOneSharedFile();
      const start = Date.now();
      const after = async (minutes: number) => {
        vi.useFakeTimers({ toFake: ["Date"], now: start + minutes * 60_000 });
        return sessionOfLink(app, owner);
      };
      expect(await after(0)).toBe("first-files");
      expect(await after(8)).toBe("first-files");
      expect(await after(10.5)).toBe("second-files");
    },
  );
});
