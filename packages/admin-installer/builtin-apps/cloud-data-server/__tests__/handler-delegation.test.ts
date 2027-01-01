/**
 * The delegated branch: an app's own server calls the broker for an outside
 * client, with the app's signature and the client's delegation token.
 *
 * The admission checks run in order (signature and `aud`, mode allowlist,
 * row, user check), and the branch never falls back to another: a refused
 * delegation must not get a second chance as the app's own session.
 *
 * "Gate passed" shows as a status other than 401 or 403: past the gate the
 * request reaches the scripted database, which answers only what a case
 * scripts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { delegationSigningKeyFromPem, sealRefreshToken } from "../src/delegation-tokens.js";
import { resetUserCheckCache } from "../src/delegation-user-check.js";
import { resetKeySetCache } from "../src/verify-user-token.js";
import type { DelegationRow } from "../src/delegation-store.js";
import type { JobRow } from "../src/job-store.js";
import { DatabaseNotReached } from "../src/database-connection.js";
import {
  READ_BEFORE_WRITE,
  ACCOUNT_APPS,
  FakeDsql,
  fakeDsqlWithGrants,
  onlyApps,
} from "./fake-dsql.js";
import { NS_SELECT, PUSH_ENV, notesNamespace, recordPublishes } from "./notice-harness.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import { secretAnswer, standInSecret } from "./parameter-store.js";
import { installUserTokenFixture, mintTestUserToken, TEST_USER_ID } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { signTestToken, type TestToken } from "./test-scope.js";

type HandlerModule = typeof import("../src/api-handler.js");

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

const CONNECTORS = "test-connectors-client";
const COGNITO_DOMAIN = "teststack.auth.us-east-1.amazoncognito.com";
const APP = "probe";
const SECRET = "probe-secret";
const key = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);

let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let setKey: HandlerModule["__setDelegationSigningKeyForTests"];
let db: FakeDsql;
/** What Cognito's token endpoint answers for a refresh. */
let refreshAnswer: () => Promise<Response>;
let refreshCalls = 0;
/** Whether Cognito's JWKS endpoint is unreachable. */
let jwksDown = false;

function row(over: Partial<DelegationRow> = {}): DelegationRow {
  const id = over.id ?? "dlg-1";
  return {
    id,
    user_id: TEST_USER_ID,
    app_id: APP,
    channel: "app",
    mode: "read",
    client_name: "Claude Code",
    cognito_refresh_ciphertext: sealRefreshToken(key.refreshKey, id, "refresh-1"),
    created_at_ms: Date.now() - 1000,
    expires_at_ms: Date.now() + 86_400_000,
    revoked_at_ms: null,
    last_used_at_ms: Date.now(),
    last_write_at_ms: Date.now(),
    client_id: null,
    redirect_host: null,
    ...over,
  };
}

function token(over: Partial<TestToken> = {}): string {
  return signTestToken(key, {
    userId: TEST_USER_ID,
    appId: APP,
    delegationId: "dlg-1",
    mode: "read",
    channel: "app",
    expiresAtMs: Date.now() + 86_400_000,
    ...over,
  });
}

function call(args: {
  method: string;
  subPath: string;
  delegation?: string;
  body?: string;
  sign?: boolean;
  appId?: string;
  extra?: Record<string, string>;
}): Promise<{ statusCode: number; body: string }> {
  const appId = args.appId ?? APP;
  const headers: Record<string, string> = {
    ...SYNC_HEADERS,
    ...(args.sign === false
      ? {}
      : signRequest({
          appId,
          hmacSecret: SECRET,
          method: args.method,
          path: args.subPath,
          ...(args.body !== undefined ? { body: args.body } : {}),
        })),
    ...(args.delegation !== undefined ? { "X-Starkeep-Delegation": args.delegation } : {}),
    ...(args.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(args.extra ?? {}),
  };
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}${args.subPath}`,
    requestContext: { http: { method: args.method } },
    headers,
    ...(args.body !== undefined ? { body: args.body } : {}),
  };
  return handler(event, context) as Promise<{ statusCode: number; body: string }>;
}

function passedGate(res: { statusCode: number }): boolean {
  return res.statusCode !== 401 && res.statusCode !== 403 && res.statusCode !== 400;
}

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.HMAC_CACHE_TTL_MS = "0";
  process.env.STARKEEP_COGNITO_DOMAIN = COGNITO_DOMAIN;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_CONNECTORS_USER_POOL_CLIENT_ID = CONNECTORS;

  const fixtureFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === `https://${COGNITO_DOMAIN}/oauth2/token`) {
      refreshCalls += 1;
      return refreshAnswer();
    }
    if (String(input) === `https://${COGNITO_DOMAIN}/oauth2/revoke`) {
      return new Response("", { status: 200 });
    }
    if (jwksDown && String(input).includes("/.well-known/jwks.json")) {
      throw new TypeError("fetch failed");
    }
    return fixtureFetch(input, init);
  });

  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  setKey = mod.__setDelegationSigningKeyForTests;
});

beforeEach(() => {
  ssmMock.reset();
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  ssmMock
    .on(GetParameterCommand)
    .rejects(new ParameterNotFound({ message: "not found", $metadata: {} }));
  standInSecret(ssmMock, `/teststack/app-creds/${APP}`, { hmacSecret: SECRET });

  setKey(key);
  resetUserCheckCache();
  refreshCalls = 0;
  refreshAnswer = async () =>
    new Response(
      JSON.stringify({
        id_token: await mintTestUserToken({
          aud: CONNECTORS,
          exp: Math.floor(Date.now() / 1000) + 900,
          "cognito:groups": ["starkeep-users"],
        }),
      }),
      { status: 200 },
    );
  db = new FakeDsql();
  db.on(/from "delegation"\."grants"/, [row() as unknown as Record<string, unknown>]);
  db.on(/update "delegation"\."grants"/, []);
  setDbFactory(db);
});

describe("admits", () => {
  it("a read delegation reading app rows", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(passedGate(res), res.body).toBe(true);
    expect(refreshCalls).toBe(1);
  });

  it("a read delegation writing a label", async () => {
    const res = await call({
      method: "POST",
      subPath: "/data/labels",
      delegation: token(),
      body: "{}",
    });
    expect(passedGate(res), res.body).toBe(true);
  });

  it("a call signed with the new secret of an app reinstalled a moment ago", async () => {
    let stored = { secret: "before-the-reinstall", version: 2 };
    ssmMock
      .on(GetParameterCommand, { Name: `/teststack/app-creds/${APP}` })
      .callsFake(async (input: { WithDecryption?: boolean }) => {
        const { secret, version } = stored;
        if (input.WithDecryption) stored = { secret: SECRET, version: 3 };
        return secretAnswer(input, JSON.stringify({ hmacSecret: secret }), version);
      });
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(passedGate(res), res.body).toBe(true);
  });

  it("asks Cognito once per ID token's life, not once per call", async () => {
    await call({ method: "GET", subPath: "/app-data/db/probe_notes", delegation: token() });
    await call({ method: "GET", subPath: "/app-data/db/probe_notes", delegation: token() });
    expect(refreshCalls).toBe(1);
  });
});

describe("while no further database connection opens", () => {
  /** The first connection serves the delegation's checks, and none opens after it. */
  function openOnce() {
    let opened = false;
    setDbFactory({
      async createClient(options) {
        if (opened) throw new DatabaseNotReached(new Error("connect ETIMEDOUT"));
        opened = true;
        return db.createClient(options);
      },
    });
  }
  const read = () =>
    call({ method: "GET", subPath: "/app-data/db/probe_notes", delegation: token() });

  it("answers 503 to a call that wrote nothing (CLOUD-RUN-102)", async () => {
    openOnce();
    expect((await read()).statusCode).toBe(503);
    expect(db.calls(/^update/)).toEqual([]);
  });

  it("answers 500 once the call recorded the delegation's use (CLOUD-RUN-103)", async () => {
    db = new FakeDsql();
    db.on(/from "delegation"\."grants"/, [
      row({ last_used_at_ms: null }) as unknown as Record<string, unknown>,
    ]);
    db.on(/update "delegation"\."grants"/, []);
    openOnce();
    expect((await read()).statusCode).toBe(500);
    expect(db.calls(/^update/)).toHaveLength(1);
  });
});

describe("refuses", () => {
  it("a read delegation writing an app row", async () => {
    const res = await call({
      method: "POST",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
      body: JSON.stringify({ row: { record_id: "x" } }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("a readwrite delegation erasing a file", async () => {
    db = new FakeDsql().on(/from "delegation"\."grants"/, [
      row({ mode: "readwrite" }) as unknown as Record<string, unknown>,
    ]);
    setDbFactory(db);
    const res = await call({
      method: "DELETE",
      subPath: "/app-data/files/notes/a.txt",
      delegation: token({ mode: "readwrite" }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("a call without the app's signature", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
      sign: false,
    });
    expect(res.statusCode).toBe(401);
  });

  it("a token for another app", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token({ appId: "photos" }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("a platform-channel token", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token({ channel: "platform" }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("a revoked delegation, at once", async () => {
    db = new FakeDsql().on(/from "delegation"\."grants"/, [
      row({ revoked_at_ms: Date.now() - 1 }) as unknown as Record<string, unknown>,
    ]);
    setDbFactory(db);
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(res.statusCode).toBe(401);
  });

  it("a delegation revoked on the connections page, at once on the same container", async () => {
    let current = row();
    db = new FakeDsql()
      .on(/update "delegation"\."grants" set "revoked_at_ms"/, () => {
        current = row({ revoked_at_ms: Date.now() });
        return [current as unknown as Record<string, unknown>];
      })
      .on(/from "delegation"\."grants"/, () => [current as unknown as Record<string, unknown>])
      .on(/update "delegation"\."grants"/, [])
      .on(/update "delegation"\."refresh_tokens"/, []);
    setDbFactory(db);
    const before = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(passedGate(before)).toBe(true);

    const csrf = "c".repeat(32);
    const session = await mintTestUserToken({
      aud: CONNECTORS,
      "cognito:groups": ["starkeep-users"],
    });
    const revoked = (await handler(
      {
        rawPath: "/connections/dlg-1/revoke",
        requestContext: { http: { method: "POST" }, domainName: "abc.execute-api.test" },
        headers: {
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
          cookie: `__Host-sk_connections=${session}; __Host-sk_connect_csrf=${csrf}`,
        },
        body: `csrf=${csrf}`,
      },
      context,
    )) as { statusCode: number };
    expect(revoked.statusCode).toBe(302);
    expect(db.calls(/update "delegation"\."grants" set "revoked_at_ms"/)).toHaveLength(1);

    const after = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(after.statusCode).toBe(401);
  });

  it("a token whose mode differs from its row", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token({ mode: "readwrite" }),
    });
    expect(res.statusCode).toBe(401);
  });

  it("a delegation whose user signed out everywhere, and revokes the row", async () => {
    refreshAnswer = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(res.statusCode).toBe(401);
    expect(db.calls(/update "delegation"\."grants" set "revoked_at_ms"/)).toHaveLength(1);
  });

  it("a user who left the data group", async () => {
    refreshAnswer = async () =>
      new Response(
        JSON.stringify({
          id_token: await mintTestUserToken({ aud: CONNECTORS, "cognito:groups": [] }),
        }),
        { status: 200 },
      );
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
    });
    expect(res.statusCode).toBe(403);
  });

  it("a delegation while Cognito's keys cannot be fetched, without revoking the row", async () => {
    jwksDown = true;
    resetKeySetCache();
    try {
      const res = await call({
        method: "GET",
        subPath: "/app-data/db/probe_notes",
        delegation: token(),
      });
      expect(res.statusCode).toBe(503);
      expect(db.calls(/update "delegation"\."grants" set "revoked_at_ms"/)).toHaveLength(0);
    } finally {
      jwksDown = false;
      resetKeySetCache();
    }
  });

  it("a token endpoint refusal that says nothing about the user, without revoking", async () => {
    for (const [status, error] of [
      [400, "invalid_client"],
      [401, "invalid_client"],
      [400, "invalid_request"],
    ] as const) {
      resetUserCheckCache();
      refreshAnswer = async () => new Response(JSON.stringify({ error }), { status });
      const res = await call({
        method: "GET",
        subPath: "/app-data/db/probe_notes",
        delegation: token(),
      });
      expect(res.statusCode).toBe(503);
    }
    expect(db.calls(/update "delegation"\."grants" set "revoked_at_ms"/)).toHaveLength(0);
  });

  it("a user token beside the delegation, rather than choosing one", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: token(),
      extra: { "X-Starkeep-User-Token": await mintTestUserToken() },
    });
    expect(res.statusCode).toBe(400);
  });

  it("a bad token, without falling back to the app's own branch", async () => {
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: "skd_not.a.token",
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("a delegation for an app that its member may not use", () => {
  const read = () =>
    call({ method: "GET", subPath: "/app-data/db/probe_notes", delegation: token() });
  const wroteRow = () => db.calls(/^update "delegation"\."grants"/);

  beforeEach(() => {
    db = new FakeDsql()
      .on(/from "delegation"\."grants"/, [
        row({ last_used_at_ms: null }) as unknown as Record<string, unknown>,
      ])
      .on(/update "delegation"\."grants"/, [])
      .on(/"app_registry"/, [{ name: "Probe" }]);
    setDbFactory(db);
  });

  it("is refused with the app's name and the code, and the row stays untouched", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos"));
    const res = await read();
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: "This account cannot use Probe on this cloud.",
      code: "APP_NOT_ALLOWED",
    });
    // Neither revoked nor counted as used: the cloud operator may give the app back.
    expect(wroteRow()).toEqual([]);
  });

  it("is neither served nor ended while the cloud cannot read the account's apps", async () => {
    let broken = true;
    db.on(ACCOUNT_APPS, () => {
      if (broken) throw new Error("the database is busy");
      return [];
    });
    const res = await read();
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe("ACCOUNT_APPS_UNAVAILABLE");
    expect(wroteRow()).toEqual([]);
    broken = false;
    expect(passedGate(await read())).toBe(true);
  });
});

describe("the connectors client", () => {
  it("is accepted on no data branch", async () => {
    const connectorsToken = await mintTestUserToken({
      aud: CONNECTORS,
      "cognito:groups": ["starkeep-users"],
    });
    // The app's own branch.
    const hmac = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      extra: { "X-Starkeep-User-Token": connectorsToken },
    });
    expect(hmac.statusCode).toBe(401);
    // The device branch: a bare token with no signature.
    process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "test-device-client";
    try {
      const device = await call({
        method: "POST",
        subPath: "/sync/exchange",
        sign: false,
        body: "{}",
        extra: { "X-Starkeep-User-Token": connectorsToken },
      });
      expect(device.statusCode).toBe(401);
    } finally {
      delete process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID;
    }
  });
});

describe("the consent pages", () => {
  it("do not answer through CloudFront", async () => {
    for (const path of ["/connect", "/connections", "/connect/jwks.json"]) {
      const res = (await handler(
        {
          rawPath: path,
          requestContext: { http: { method: "GET" }, domainName: "abc.execute-api.test" },
          headers: { "x-starkeep-origin": "anything" },
        },
        context,
      )) as { statusCode: number };
      expect(res.statusCode, path).toBe(404);
    }
  });

  it("publish the public key on the gateway's own hostname", async () => {
    const res = (await handler(
      {
        rawPath: "/connect/jwks.json",
        requestContext: { http: { method: "GET" }, domainName: "abc.execute-api.test" },
        headers: {},
      },
      context,
    )) as { statusCode: number; body: string };
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).keys[0].kid).toBe(key.kid);
  });
});

describe("the job channel", () => {
  const ENROLLMENT = "enr-1";
  function jobRow(over: Partial<JobRow> = {}): Record<string, unknown> {
    const row: JobRow = {
      id: ENROLLMENT,
      user_id: TEST_USER_ID,
      app_id: APP,
      job: "tick",
      mode: "read",
      time_zone: "UTC",
      time_of_day: null,
      cognito_refresh_ciphertext: sealRefreshToken(key.refreshKey, ENROLLMENT, "refresh-1"),
      created_at_ms: Date.now() - 1000,
      updated_at_ms: Date.now() - 1000,
      revoked_at_ms: null,
      next_due_at_ms: null,
      lease_id: "run-1",
      lease_until_ms: Date.now() + 60_000,
      last_started_at_ms: Date.now() - 10,
      last_finished_at_ms: null,
      last_status: null,
      last_message: null,
      attention: null,
      failures: 0,
      ...over,
    };
    return row as unknown as Record<string, unknown>;
  }
  function jobToken(over: Partial<TestToken> = {}): string {
    return token({
      delegationId: ENROLLMENT,
      channel: "job",
      job: { name: "tick", runId: "run-1" },
      expiresAtMs: Date.now() + 60_000,
      ...over,
    });
  }
  function enrolled(over: Partial<JobRow> = {}) {
    db = new FakeDsql();
    db.on(/from "delegation"\."jobs"/, [jobRow(over)]);
    db.on(/update "delegation"\."jobs"/, []);
    setDbFactory(db);
    setKey(key);
  }
  const read = (delegation: string) =>
    call({ method: "GET", subPath: "/app-data/db/probe_notes", delegation });

  it("admits a run that holds its enrollment's lease", async () => {
    enrolled();
    const res = await read(jobToken());
    expect(passedGate(res), res.body).toBe(true);
    expect(db.calls(/from "delegation"\."grants"/)).toHaveLength(0);
  });

  it("refuses a run whose lease passed to another run", async () => {
    enrolled({ lease_id: "run-2" });
    expect((await read(jobToken())).statusCode).toBe(401);
  });

  it("admits the next run on a container that cached the last run's lease", async () => {
    enrolled();
    expect(passedGate(await read(jobToken()))).toBe(true);
    // The first run ended and a "run now" claimed a new lease within the
    // row cache's minute. The cached row still names run-1.
    db = new FakeDsql();
    db.on(/from "delegation"\."jobs"/, [jobRow({ lease_id: "run-2" })]);
    db.on(/update "delegation"\."jobs"/, []);
    setDbFactory(db);
    const res = await read(jobToken({ job: { name: "tick", runId: "run-2" } }));
    expect(passedGate(res), res.body).toBe(true);
  });

  it("still refuses an ended run's token on a container that cached its lease", async () => {
    enrolled();
    expect(passedGate(await read(jobToken()))).toBe(true);
    db = new FakeDsql();
    db.on(/from "delegation"\."jobs"/, [jobRow({ lease_id: "run-2" })]);
    db.on(/update "delegation"\."jobs"/, []);
    setDbFactory(db);
    // run-1's own token keeps working until the cached row expires, which
    // the row cache's minute bounds; a token for a run the row never held
    // is refused after one fresh read.
    const res = await read(jobToken({ job: { name: "tick", runId: "run-3" } }));
    expect(res.statusCode).toBe(401);
    expect(db.calls(/from "delegation"\."jobs"/)).toHaveLength(1);
  });

  it("refuses a run whose lease expired, while the token has not", async () => {
    enrolled({ lease_until_ms: Date.now() - 1 });
    expect((await read(jobToken())).statusCode).toBe(401);
  });

  it("refuses a run with no lease at all", async () => {
    enrolled({ lease_id: null, lease_until_ms: null });
    expect((await read(jobToken())).statusCode).toBe(401);
  });

  it("refuses a turned-off enrollment", async () => {
    enrolled({ revoked_at_ms: Date.now() - 5 });
    expect((await read(jobToken())).statusCode).toBe(401);
  });

  it("refuses a token for another job, user or mode", async () => {
    enrolled({ job: "other" });
    expect((await read(jobToken())).statusCode).toBe(401);
    enrolled({ user_id: "someone-else" });
    expect((await read(jobToken())).statusCode).toBe(401);
    enrolled({ mode: "read" });
    expect((await read(jobToken({ mode: "readwrite" }))).statusCode).toBe(401);
  });

  it("admits a run at a narrower mode than the enrollment's", async () => {
    enrolled({ mode: "readwrite" });
    const res = await read(jobToken());
    expect(passedGate(res), res.body).toBe(true);
  });

  it("sends one rows notice on the app's channel for a row a readwrite run writes (SYNC-403)", async () => {
    Object.assign(process.env, PUSH_ENV);
    try {
      db = fakeDsqlWithGrants()
        .on(/from "delegation"\."jobs"/, [jobRow({ mode: "readwrite" })])
        .on(/update "delegation"\."jobs"/, [])
        .on(NS_SELECT, [notesNamespace(APP)])
        .on(READ_BEFORE_WRITE, [])
        .on(/insert into "app_data"\."probe__notes"/, [{ written: 1 }]);
      setDbFactory(db);
      setKey(key);
      const sent = recordPublishes(db);
      const res = await call({
        method: "POST",
        subPath: "/app-data/db/notes",
        delegation: jobToken({ mode: "readwrite" }),
        body: JSON.stringify({ row: { id: "n1", text: "from a job" } }),
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(sent.map((s) => s.topic)).toEqual([
        `starkeep/teststack/lib/${TEST_USER_ID}/ch/${APP}`,
      ]);
      expect(sent[0]!.body).toMatchObject({ v: 1, kind: "rows", origin: null });
    } finally {
      for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
    }
  });

  it("holds a read job to the read allowlist", async () => {
    enrolled();
    const res = await call({
      method: "POST",
      subPath: "/app-data/db/probe_notes",
      delegation: jobToken(),
      body: "{}",
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatch(/read job may not call/);
  });

  it("stops the enrollment of a user who signed out everywhere, without revoking it", async () => {
    enrolled();
    refreshAnswer = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    expect((await read(jobToken())).statusCode).toBe(401);
    const stop = db.calls(/update "delegation"\."jobs" set "attention"/);
    expect(stop).toHaveLength(1);
    expect(stop[0]!.values).toContain("signed-out");
    expect(db.calls(/"revoked_at_ms" =/)).toHaveLength(0);
  });

  it("refuses a run whose member may not use the app, and leaves the stop to the dispatcher", async () => {
    enrolled();
    db.on(ACCOUNT_APPS, onlyApps("photos")).on(/"app_registry"/, [{ name: "Probe" }]);
    const res = await read(jobToken());
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe("APP_NOT_ALLOWED");
    expect(db.calls(/update "delegation"\."jobs"/)).toEqual([]);
  });

  it("answers 503 to a run while the cloud cannot read the account's apps, and stops nothing", async () => {
    enrolled();
    db.on(ACCOUNT_APPS, () => {
      throw new Error("the database is busy");
    });
    const res = await read(jobToken());
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe("ACCOUNT_APPS_UNAVAILABLE");
    expect(db.calls(/update "delegation"\."jobs"/)).toEqual([]);
  });

  it("refuses a job token without the app's signature", async () => {
    enrolled();
    const res = await call({
      method: "GET",
      subPath: "/app-data/db/probe_notes",
      delegation: jobToken(),
      sign: false,
    });
    expect(res.statusCode).toBe(401);
  });
});
