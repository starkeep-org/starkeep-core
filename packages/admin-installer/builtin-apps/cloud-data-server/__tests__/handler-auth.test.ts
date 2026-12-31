/**
 * Handler auth-gate tests.
 *
 * SSM and STS are mocked with aws-sdk-client-mock. The database answers only
 * the gate's own read, which apps the account may use, and fails every other
 * statement, so any request that passes the gate fails with a 500. That makes
 * "gate passed" observable as `statusCode === 500` (vs 401 for a rejected gate).
 * The app's health check answers 200 past the gate, whatever the database says.
 *
 * The handler's module-level caches (HMAC secrets, STS creds) persist across
 * tests in this file — every case uses a distinct appId except the two cache
 * tests, which rely on reuse deliberately.
 */
import { CLOUD_MIGRATION_CATALOG } from "../../../src/dsql-migrations/catalog.js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import { PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
// The app's health check asks the bucket whether it answers.
mockClient(S3Client);

const ACCOUNT_ID = "123456789012";
const context: LambdaContext = {
  invokedFunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:teststack-cds`,
};

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let db: FakeDsql;

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "fake.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  // Expected 500s log "Handler error:" — keep test output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
  ({ token: userToken } = await installUserTokenFixture());
  ({ handler, __setDatabaseClientFactoryForTests: setDbFactory } =
    await import("../src/api-handler.js"));
});

let userToken = "";

beforeEach(() => {
  ssmMock.reset();
  stsMock.reset();
  db = new FakeDsql();
  setDbFactory(db);
});

function scriptSecret(appId: string, hmacSecret: string) {
  ssmMock
    .on(GetParameterCommand, { Name: `/teststack/app-creds/${appId}`, WithDecryption: true })
    .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret }) } });
}

function scriptAssumeRole() {
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
}

/** The names of the roles the broker took on, in order. */
const assumedRoles = () =>
  stsMock.commandCalls(AssumeRoleCommand).map((c) => c.args[0].input.RoleArn!.split("/")[1]);

function makeEvent(args: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
  /** `null` to send none; a string to send a specific one. */
  userToken?: string | null;
}): APIGatewayEvent {
  return {
    rawPath: args.path,
    requestContext: { http: { method: args.method } },
    // A valid end-user token unless the case is explicitly about its absence.
    // Every data-plane call needs one; the cases below that omit it pass
    // `userToken: null`.
    headers: {
      ...(args.userToken === null ? {} : { "X-Starkeep-User-Token": args.userToken ?? userToken }),
      ...(args.headers ?? {}),
    },
    ...(args.body !== undefined ? { body: args.body } : {}),
    ...(args.isBase64Encoded !== undefined ? { isBase64Encoded: args.isBase64Encoded } : {}),
  };
}

function errorOf(res: { body: string }): string {
  return (JSON.parse(res.body) as { error: string }).error;
}

describe("unauthenticated routes", () => {
  it("GET /health returns 200 without consulting SSM", async () => {
    const res = await handler(makeEvent({ method: "GET", path: "/health" }), context);
    expect(res.statusCode).toBe(200);
    expect(ssmMock.calls()).toHaveLength(0);
  });

  it("GET /health reports the protocol version the app installer checks", async () => {
    const res = await handler(makeEvent({ method: "GET", path: "/health" }), context);
    expect(JSON.parse(res.body as string)).toEqual({
      status: "ok",
      protocolVersion: PROTOCOL_VERSION,
      syncProtocolVersion: 2,
      databaseUpgrade: CLOUD_MIGRATION_CATALOG.at(-1)!.id,
    });
  });

  it("OPTIONS returns 200", async () => {
    const res = await handler(makeEvent({ method: "OPTIONS", path: "/apps/whatever" }), context);
    expect(res.statusCode).toBe(200);
  });

  it("paths outside /apps/{appId} return 404", async () => {
    const res = await handler(makeEvent({ method: "GET", path: "/nope" }), context);
    expect(res.statusCode).toBe(404);
  });
});

describe("HMAC gate", () => {
  it("401s an app with no SSM credential parameter", async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(new ParameterNotFound({ message: "not found", $metadata: {} }));
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/ghost-app/health", userToken: null }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Unknown app: ghost-app");
  });

  it("401s requests missing the signature headers", async () => {
    scriptSecret("app-nohdr", "secret-nohdr");
    // No token either: a token with no signature is a signed-in device's
    // shape, which `handler-device-token.test.ts` covers.
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-nohdr/health", userToken: null }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toMatch(/Missing X-Starkeep-App/);
    expect(stsMock.calls()).toHaveLength(0);
  });

  it("401s a header appId that does not match the path, without assuming a role", async () => {
    scriptSecret("app-mismatch", "secret-mismatch");
    const headers = signRequest({
      appId: "other-app",
      hmacSecret: "secret-mismatch",
      method: "GET",
      path: "/health",
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-mismatch/health", headers }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Header appId does not match path");
    expect(stsMock.calls()).toHaveLength(0);
  });

  it("401s a signature made with the wrong secret", async () => {
    scriptSecret("app-badsig", "the-real-secret");
    const headers = signRequest({
      appId: "app-badsig",
      hmacSecret: "some-other-secret",
      method: "GET",
      path: "/health",
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-badsig/health", headers }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Invalid signature");
  });

  it("401s a stale signature outside the freshness window", async () => {
    scriptSecret("app-stale", "secret-stale");
    const headers = signRequest({
      appId: "app-stale",
      hmacSecret: "secret-stale",
      method: "GET",
      path: "/health",
      timestamp: Date.now() - 10 * 60_000,
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-stale/health", headers }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Stale or invalid signature timestamp");
    expect(stsMock.calls()).toHaveLength(0);
  });

  it("401s a signature replayed against a different path (path binding)", async () => {
    scriptSecret("app-pathbind", "secret-pathbind");
    // Signed for /health, presented at /data/types.
    const headers = signRequest({
      appId: "app-pathbind",
      hmacSecret: "secret-pathbind",
      method: "GET",
      path: "/health",
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-pathbind/data/types", headers }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Invalid signature");
    expect(stsMock.calls()).toHaveLength(0);
  });

  it("passes a valid GET signature and assumes the per-app role", async () => {
    scriptSecret("app-valid", "secret-valid");
    scriptAssumeRole();
    // GET signs over the empty body on both sides (sign.ts / validateAppHmac).
    const headers = signRequest({
      appId: "app-valid",
      hmacSecret: "secret-valid",
      method: "GET",
      path: "/health",
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/app-valid/health", headers }),
      context,
    );
    expect(res.statusCode).toBe(200);
    const assumeCalls = stsMock.commandCalls(AssumeRoleCommand);
    expect(assumeCalls).toHaveLength(1);
    expect(assumeCalls[0]!.args[0].input.RoleArn).toBe(
      `arn:aws:iam::${ACCOUNT_ID}:role/teststack-app-app-valid-role`,
    );
  });

  it("verifies base64-encoded bodies against the decoded bytes", async () => {
    scriptSecret("app-b64", "secret-b64");
    scriptAssumeRole();
    const bodyBytes = Buffer.from(JSON.stringify({ hello: "wörld" }), "utf8");
    const headers = signRequest({
      appId: "app-b64",
      hmacSecret: "secret-b64",
      method: "POST",
      path: "/data/records",
      body: bodyBytes,
    });
    const res = await handler(
      makeEvent({
        method: "POST",
        path: "/apps/app-b64/data/records",
        headers,
        body: bodyBytes.toString("base64"),
        isBase64Encoded: true,
      }),
      context,
    );
    expect(res.statusCode).toBe(500); // gate passed (≠ 401), failed at its first statement
    expect(assumedRoles()).toContain("teststack-app-app-b64-role");
  });
});

describe("warm-instance caches", () => {
  it("fetches the HMAC secret from SSM once per app within the TTL", async () => {
    // A container sees a reinstalled app's new secret once the 5-minute TTL
    // lapses.
    scriptSecret("app-cache", "secret-cache");
    scriptAssumeRole();
    const headers = signRequest({
      appId: "app-cache",
      hmacSecret: "secret-cache",
      method: "GET",
      path: "/health",
    });
    const event = makeEvent({ method: "GET", path: "/apps/app-cache/health", headers });
    expect((await handler(event, context)).statusCode).toBe(200);
    expect((await handler(event, context)).statusCode).toBe(200);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
  });

  it("assumes the per-app role once per app while the session is fresh", async () => {
    scriptSecret("app-stscache", "secret-stscache");
    scriptAssumeRole();
    const headers = signRequest({
      appId: "app-stscache",
      hmacSecret: "secret-stscache",
      method: "GET",
      path: "/health",
    });
    const event = makeEvent({ method: "GET", path: "/apps/app-stscache/health", headers });
    expect((await handler(event, context)).statusCode).toBe(200);
    expect((await handler(event, context)).statusCode).toBe(200);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
  });
});

describe("the end-user gate", () => {
  /**
   * The HMAC says which app is calling. This says a real person is behind it.
   *
   * The app's grants decide what the app may touch. They do not replace a check
   * of the user: without one, an unauthenticated browser could drive an app's
   * credential straight through this gate.
   *
   * "Gate passed" is a 500 from pg connect, as everywhere else in this file.
   */
  const DATA_PATHS = ["/data/records", "/files/x", "/sync/exchange", "/app-data/db/projects"];

  function signedFor(appId: string, subPath: string, method = "GET") {
    return signRequest({ appId, hmacSecret: `secret-${appId}`, method, path: subPath });
  }

  it("refuses an HMAC-valid request carrying no user token", async () => {
    scriptSecret("app-nouser", "secret-app-nouser");
    scriptAssumeRole();
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-nouser/data/records",
        headers: signedFor("app-nouser", "/data/records"),
        userToken: null,
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toContain("Missing X-Starkeep-User-Token");
    // A caller with no end user must not reach a role assumption.
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  // Only the data group gives an account common data. Being an admin gives none.
  it("refuses an account in no group, and an admin outside the data group, before any role assumption (ACCESS-179)", async () => {
    for (const groups of [[], ["starkeep-admins"]]) {
      const appId = `app-groups-${groups.length}-${groups.join("-") || "none"}`;
      scriptSecret(appId, `secret-${appId}`);
      scriptAssumeRole();
      const token = await mintTestUserToken({ "cognito:groups": groups });
      const res = await handler(
        makeEvent({
          method: "GET",
          path: `/apps/${appId}/data/records`,
          headers: signedFor(appId, "/data/records"),
          userToken: token,
        }),
        context,
      );
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body as string)).toMatchObject({
        error: "This account has no common data on this cloud",
        code: "NO_COMMON_DATA",
      });
      expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
    }
  });

  it("refuses on every data path, with no route carve-out", async () => {
    // The property is "no exemptions", so it is asserted over the whole
    // reserved surface rather than on one representative path.
    for (const subPath of DATA_PATHS) {
      const appId = `app-nc-${subPath.replace(/\W/g, "")}`;
      scriptSecret(appId, `secret-${appId}`);
      scriptAssumeRole();
      const res = await handler(
        makeEvent({
          method: "GET",
          path: `/apps/${appId}${subPath}`,
          headers: signedFor(appId, subPath),
          userToken: null,
        }),
        context,
      );
      expect(res.statusCode, subPath).toBe(401);
    }
  });

  it("admits an HMAC-valid request carrying a good one", async () => {
    scriptSecret("app-gooduser", "secret-app-gooduser");
    scriptAssumeRole();
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-gooduser/data/records",
        headers: signedFor("app-gooduser", "/data/records"),
      }),
      context,
    );
    expect(res.statusCode).toBe(500);
  });

  it("refuses an expired token", async () => {
    scriptSecret("app-expired", "secret-app-expired");
    scriptAssumeRole();
    const expired = await mintTestUserToken({ exp: Math.floor(Date.now() / 1000) - 1 });
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-expired/data/records",
        headers: signedFor("app-expired", "/data/records"),
        userToken: expired,
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toContain("Invalid or expired end-user token");
  });

  it("refuses a token minted for a different pool client", async () => {
    scriptSecret("app-wrongaud", "secret-app-wrongaud");
    scriptAssumeRole();
    const foreign = await mintTestUserToken({ aud: "some-other-app-client" });
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-wrongaud/data/records",
        headers: signedFor("app-wrongaud", "/data/records"),
        userToken: foreign,
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses admin-client, device-client and mobile-client tokens, even under a good HMAC", async () => {
    // STARKEEP_USER_POOL_CLIENT_ID names the cloud-apps client. An admin's
    // token converts into AdminAppRole through the identity pool, a device
    // token carries the desktop's scope, and a mobile token needs an attested
    // key: none of them may pass here as a cloud app's session.
    process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "device-client";
    process.env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID = "mobile-client";
    try {
      for (const aud of ["admin-client", "device-client", "mobile-client"]) {
        scriptSecret("app-otherclients", "secret-app-otherclients");
        scriptAssumeRole();
        const res = await handler(
          makeEvent({
            method: "GET",
            path: "/apps/app-otherclients/data/records",
            headers: signedFor("app-otherclients", "/data/records"),
            userToken: await mintTestUserToken({ aud }),
          }),
          context,
        );
        expect(res.statusCode, aud).toBe(401);
      }
    } finally {
      delete process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID;
      delete process.env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID;
    }
  });

  it("refuses an access token where an id token is required", async () => {
    scriptSecret("app-accesstok", "secret-app-accesstok");
    scriptAssumeRole();
    const access = await mintTestUserToken({ token_use: "access" });
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-accesstok/data/records",
        headers: signedFor("app-accesstok", "/data/records"),
        userToken: access,
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses garbage rather than throwing a 500 that looks like an outage", async () => {
    scriptSecret("app-garbage", "secret-app-garbage");
    scriptAssumeRole();
    for (const junk of ["not-a-jwt", "a.b", "...", ""]) {
      const res = await handler(
        makeEvent({
          method: "GET",
          path: "/apps/app-garbage/data/records",
          headers: signedFor("app-garbage", "/data/records"),
          userToken: junk === "" ? null : junk,
        }),
        context,
      );
      expect(res.statusCode, junk).toBe(401);
    }
  });

  it("leaves the per-app liveness check reachable", async () => {
    // A liveness check that requires a signed-in user cannot tell "down" from
    // "signed out", which is the one thing it exists to answer.
    scriptSecret("app-health", "secret-app-health");
    scriptAssumeRole();
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/apps/app-health/health",
        headers: signedFor("app-health", "/health"),
        userToken: null,
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
  });
});

describe("an app that the member's account may not use", () => {
  const ROUTES = [
    ["POST", "/sync/exchange"],
    ["GET", "/data/records"],
    ["GET", "/app-data/db/tasks"],
    ["POST", "/files/presign"],
    ["GET", "/vault"],
    ["PUT", "/vault/feed"],
    ["GET", "/jobs"],
    ["POST", "/jobs/digest/run"],
    ["POST", "/browser/keys"],
    ["GET", "/public-shares"],
  ] as const;

  /** The app's server asks for its signed-in member. */
  function ask(method: string, subPath: string, appId = "planner", token = userToken) {
    scriptSecret(appId, `secret-${appId}`);
    scriptAssumeRole();
    const body = method === "GET" ? undefined : "{}";
    return handler(
      makeEvent({
        method,
        path: `/apps/${appId}${subPath}`,
        headers: {
          ...SYNC_HEADERS,
          ...signRequest({
            appId,
            hmacSecret: `secret-${appId}`,
            method,
            path: subPath,
            ...(body ? { body } : {}),
          }),
        },
        ...(body ? { body } : {}),
        userToken: token,
      }),
      context,
    );
  }
  const limitTo = (...apps: string[]) =>
    db
      .on(ACCOUNT_APPS, onlyApps(...apps))
      .on(/select "name" from "platform"\."app_registry"/, [{ name: "Planner" }]);

  it("gets the same forbidden answer on every route, and nothing is read as the app (ACCESS-266)", async () => {
    limitTo("photos");
    for (const [method, subPath] of ROUTES) {
      const res = await ask(method, subPath);
      expect(res.statusCode, subPath).toBe(403);
      expect(JSON.parse(res.body), subPath).toEqual({
        error: "This account cannot use Planner on this cloud.",
        code: "APP_NOT_ALLOWED",
      });
    }
    expect(assumedRoles()).not.toContain("teststack-app-planner-role");
    expect(db.log).toHaveLength(2);
  });

  it("serves the apps on the member's list, and members whom nobody limited", async () => {
    db.on(ACCOUNT_APPS, ({ values }) => (values[0] === "test-user" ? onlyApps("planner") : []));
    expect((await ask("GET", "/data/records")).statusCode).toBe(500);
    const other = await mintTestUserToken({ sub: "user-b" });
    expect((await ask("GET", "/data/records", "photos", other)).statusCode).toBe(500);
    expect((await ask("GET", "/data/records", "photos")).statusCode).toBe(403);
  });

  // A busy or broken database must never read as "no access".
  it("asks the app to try again while the cloud cannot check, and refuses nothing", async () => {
    let broken = true;
    db.on(ACCOUNT_APPS, () => {
      if (broken) throw new Error("too many connections");
      return [];
    });
    for (const [method, subPath] of ROUTES) {
      const res = await ask(method, subPath);
      expect(res.statusCode, subPath).toBe(503);
      expect(JSON.parse(res.body), subPath).toEqual({
        error: "The cloud could not check this account's apps. Try again.",
        code: "ACCOUNT_APPS_UNAVAILABLE",
      });
    }
    expect(assumedRoles()).not.toContain("teststack-app-planner-role");
    broken = false;
    expect((await ask("GET", "/data/records")).statusCode).toBe(500);
  });

  it("answers about common data alone for an account that has neither common data nor the app (ACCESS-513)", async () => {
    limitTo();
    const token = await mintTestUserToken({ "cognito:groups": [] });
    const res = await ask("GET", "/data/records", "planner", token);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: "This account has no common data on this cloud",
      code: "NO_COMMON_DATA",
    });
    expect(db.calls(ACCOUNT_APPS)).toEqual([]);
  });

  it("answers the app's health check, which names no member", async () => {
    limitTo();
    scriptSecret("planner", "secret-planner");
    scriptAssumeRole();
    const headers = signRequest({
      appId: "planner",
      hmacSecret: "secret-planner",
      method: "GET",
      path: "/health",
    });
    const res = await handler(
      makeEvent({ method: "GET", path: "/apps/planner/health", headers, userToken: null }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(db.calls(ACCOUNT_APPS)).toEqual([]);
  });

  it("reaches the app again in a container that asks anew", async () => {
    let apps = onlyApps();
    db.on(ACCOUNT_APPS, () => apps).on(/"app_registry"/, []);
    expect((await ask("GET", "/data/records")).statusCode).toBe(403);
    apps = onlyApps("planner");
    __resetAccountAppsForTests();
    expect((await ask("GET", "/data/records")).statusCode).toBe(500);
  });
});
