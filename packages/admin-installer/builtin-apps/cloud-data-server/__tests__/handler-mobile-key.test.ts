/**
 * The broker's mobile branch: a mobile app registers an attested key, then
 * signs every request with it, and acts with its own app's grants alone.
 *
 * Same harness convention as `handler-device-token.test.ts`: the database is
 * a fake client that answers the mobile-identity reads and the read of the
 * account's apps, and throws on anything
 * else, so "gate passed" is observable as a 500 and "gate refused" as a 401
 * or 403. `integration/two-users-routes.test.ts` drives the scoped exchange
 * against real SQL.
 */
import { createHash, sign } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  SSMClient,
  GetParameterCommand,
  ParameterAlreadyExists,
  ParameterNotFound,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { SecurityLevel } from "@peculiar/asn1-android";
import { mobileSignedMessage } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { genuinePhone, type PhoneProof } from "../src/genuine-phone.js";
import { resetMobileKeyCaches } from "../src/mobile-keys.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { ACCOUNT_APPS, onlyApps } from "./fake-dsql.js";
import {
  TEST_CERT_DIGEST,
  TEST_PACKAGE,
  emulatorAuthority,
  testAuthority,
  type KeyPair,
  type TestAuthority,
} from "./attestation-chain.js";
import { PHONE_PROOFS as EMULATOR_BUILD_PROOFS } from "../../../../../e2e-aws/src/emulator-cloud/phone-proofs.js";

/** The proofs the handler trusts, in place of `phone-proofs.ts`; each test sets them. */
const proofs = vi.hoisted((): PhoneProof[] => []);
vi.mock("../src/phone-proofs.js", () => ({ PHONE_PROOFS: proofs }));

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const MOBILE_CLIENT_ID = "test-mobile-client";
const authority = testAuthority();

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setRevoked: HandlerModule["__setRevokedSerialsForTests"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let takeOverlapRefusals: HandlerModule["__takeOverlapRefusalsForTests"];

/** SSM parameters the broker has written. */
let parameters: Map<string, string>;
/** The apps whose Android build is registered. */
let identities: Array<{ app_id: string; android_package: string; android_cert_digests: string }>;

function mobileToken(over: Record<string, unknown> = {}): Promise<string> {
  return mintTestUserToken({
    aud: MOBILE_CLIENT_ID,
    "cognito:groups": ["starkeep-users"],
    ...over,
  });
}

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "fake.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.HMAC_CACHE_TTL_MS = "0";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID = MOBILE_CLIENT_ID;
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setRevoked = mod.__setRevokedSerialsForTests;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  takeOverlapRefusals = mod.__takeOverlapRefusalsForTests;
});

/** What the read of the member's apps answers: no stored choice unless a test sets one. */
let accountApps: () => Record<string, unknown>[];

beforeEach(() => {
  accountApps = () => [];
  resetMobileKeyCaches();
  proofs.splice(0, proofs.length, genuinePhone([authority.rootPem]));
  setRevoked(new Set());
  parameters = new Map();
  identities = [
    {
      app_id: "photos",
      android_package: TEST_PACKAGE,
      android_cert_digests: JSON.stringify([TEST_CERT_DIGEST]),
    },
  ];
  setDbFactory({
    createClient: async () => ({
      async query(text: string, values?: unknown[]) {
        if (text.includes("app_mobile_identities")) {
          const rows = values?.length
            ? identities.filter((i) => i.app_id === values[0])
            : identities;
          return { rows };
        }
        if (ACCOUNT_APPS.test(text)) return { rows: accountApps() };
        if (text.startsWith('select "name" from "platform"."app_registry"')) {
          return { rows: [{ name: "Photos" }] };
        }
        throw new Error("past the gate: the database was reached");
      },
      async end() {},
    }),
  });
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
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name: string }) => {
    const value = parameters.get(input.Name);
    if (value !== undefined) return { Parameter: { Value: value } };
    if (/^\/[^/]+\/app-creds\//.test(input.Name)) {
      return { Parameter: { Value: JSON.stringify({ hmacSecret: "s" }) } };
    }
    throw new ParameterNotFound({ message: "not found", $metadata: {} });
  });
  ssmMock
    .on(PutParameterCommand)
    .callsFake(async (input: { Name: string; Value: string; Overwrite?: boolean }) => {
      if (parameters.has(input.Name) && !input.Overwrite) {
        throw new ParameterAlreadyExists({ message: "exists", $metadata: {} });
      }
      parameters.set(input.Name, input.Value);
      return {};
    });
});

afterEach(() => {
  // A refused overlap on a path that logs and carries on fails nothing else.
  expect(takeOverlapRefusals()).toEqual([]);
});

function event(args: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): APIGatewayEvent {
  return {
    rawPath: args.path,
    requestContext: { http: { method: args.method } },
    headers: { ...SYNC_HEADERS, ...args.headers },
    ...(args.body !== undefined ? { body: args.body } : {}),
  };
}

function errorOf(res: { body: string }): string {
  return (JSON.parse(res.body) as { error: string }).error;
}

/** Register a key, as the phone does right after signing in. */
async function register(
  token: string,
  claims: Partial<Parameters<typeof authority.chain>[0]> = {},
  from: TestAuthority = authority,
): Promise<{ status: number; body: Record<string, unknown>; key: KeyPair }> {
  const challenge = createHash("sha256").update(token).digest();
  const { chain, key } = from.chain({ challenge, ...claims });
  const res = await handler(
    event({
      method: "POST",
      path: "/apps/starkeep-drive/mobile/keys",
      headers: { "X-Starkeep-User-Token": token },
      body: JSON.stringify({ chain: chain.map((c) => c.toString("base64")) }),
    }),
    context,
  );
  return { status: res.statusCode, body: JSON.parse(res.body), key };
}

/** The headers a phone sends with a signed request. */
function signed(
  token: string,
  keyId: string,
  key: KeyPair,
  req: { method: string; appId?: string; subPath: string; body?: string; ts?: number },
): Record<string, string> {
  const ts = req.ts ?? Date.now();
  const message = mobileSignedMessage(
    req.appId ?? "starkeep-drive",
    req.method,
    req.subPath,
    ts,
    Buffer.from(req.body ?? "", "utf8"),
  );
  return {
    "X-Starkeep-User-Token": token,
    "X-Starkeep-Key-Id": keyId,
    "X-Starkeep-Key-Sig": sign("sha256", message, key.privateKey).toString("base64"),
    "X-Starkeep-App-Ts": String(ts),
  };
}

describe("registering an attested key", () => {
  it("registers a key attested to an app's declared build, for the token's user", async () => {
    const token = await mobileToken();
    const { status, body, key } = await register(token);
    expect(status).toBe(200);
    expect(body.appId).toBe("photos");
    const spki = key.publicKey.export({ type: "spki", format: "der" });
    expect(body.keyId).toBe(createHash("sha256").update(spki).digest("hex"));
    const stored = JSON.parse(parameters.get(`/teststack/platform/mobile-keys/${body.keyId}`)!);
    expect(stored).toMatchObject({ userId: "test-user", appId: "photos" });
  });

  it("registers the same key again idempotently", async () => {
    const token = await mobileToken();
    const first = await register(token);
    const again = await register(token, { key: first.key });
    expect(again.status).toBe(200);
    expect(again.body.keyId).toBe(first.body.keyId);
    expect([...parameters.keys()]).toEqual([`/teststack/platform/mobile-keys/${first.body.keyId}`]);
  });

  const refusals: Array<[string, Partial<Parameters<typeof authority.chain>[0]>]> = [
    ["a wrong challenge", { challenge: Buffer.alloc(32, 9) }],
    ["an unknown package", { packageName: "com.evil.photos" }],
    ["a wrong certificate digest", { certDigests: ["ab".repeat(32)] }],
    ["a software-level key", { securityLevel: SecurityLevel.software }],
    ["an unlocked device", { deviceLocked: false }],
  ];
  it("refuses an attestation that is wrong in one claim, and stores no key (ACCESS-088, ACCESS-090)", async () => {
    for (const [label, claims] of refusals) {
      const { status } = await register(await mobileToken(), claims);
      expect(status, label).toBe(403);
      expect(parameters.size, label).toBe(0);
    }
  });

  it("refuses a revoked certificate", async () => {
    setRevoked(new Set(["2"]));
    expect((await register(await mobileToken())).status).toBe(403);
  });

  it("refuses a token from any client but the mobile-apps client", async () => {
    for (const aud of ["test-client-id", "device-client"]) {
      expect((await register(await mobileToken({ aud }))).status, aud).toBe(401);
    }
  });

  it("refuses an app whose mobile build is no longer registered", async () => {
    identities = [];
    expect((await register(await mobileToken())).status).toBe(403);
  });
});

describe("a signed request", () => {
  const EXCHANGE = { method: "POST", subPath: "/sync/exchange", body: "{}" };

  async function registered() {
    const token = await mobileToken();
    const { body, key } = await register(token);
    return { token, keyId: body.keyId as string, key };
  }

  it("passes the gate for Drive's exchange", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/starkeep-drive/sync/exchange",
        headers: signed(token, keyId, key, EXCHANGE),
        body: "{}",
      }),
      context,
    );
    // Past the gate and the registration check: the exchange reached the database.
    expect(res.statusCode).toBe(500);
  });

  it("refuses a bad signature", async () => {
    const { token, keyId, key } = await registered();
    const headers = signed(token, keyId, key, { ...EXCHANGE, body: '{"other":1}' });
    const res = await handler(
      event({ method: "POST", path: "/apps/starkeep-drive/sync/exchange", headers, body: "{}" }),
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toMatch(/signature/);
  });

  it("refuses a stale timestamp", async () => {
    const { token, keyId, key } = await registered();
    const headers = signed(token, keyId, key, { ...EXCHANGE, ts: Date.now() - 10 * 60_000 });
    const res = await handler(
      event({ method: "POST", path: "/apps/starkeep-drive/sync/exchange", headers, body: "{}" }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses a key that belongs to another user", async () => {
    const { keyId, key } = await registered();
    const other = await mobileToken({ sub: "user-b" });
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/starkeep-drive/sync/exchange",
        headers: signed(other, keyId, key, EXCHANGE),
        body: "{}",
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses an expired token", async () => {
    const { keyId, key } = await registered();
    const expired = await mobileToken({ exp: Math.floor(Date.now() / 1000) - 60 });
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/starkeep-drive/sync/exchange",
        headers: signed(expired, keyId, key, EXCHANGE),
        body: "{}",
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("passes the gate for its attested app's own exchange", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/photos/sync/exchange",
        headers: signed(token, keyId, key, { ...EXCHANGE, appId: "photos" }),
        body: "{}",
      }),
      context,
    );
    // Past the gate and the registration check: the exchange reached the database.
    expect(res.statusCode).toBe(500);
  });

  it("refuses every other app's channel", async () => {
    const { token, keyId, key } = await registered();
    for (const appId of ["notes", "probe"]) {
      const res = await handler(
        event({
          method: "POST",
          path: `/apps/${appId}/sync/exchange`,
          headers: signed(token, keyId, key, { ...EXCHANGE, appId }),
          body: "{}",
        }),
        context,
      );
      expect(res.statusCode, appId).toBe(403);
    }
  });

  it("refuses a signature made for another channel", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/photos/sync/exchange",
        headers: signed(token, keyId, key, EXCHANGE),
        body: "{}",
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses a push carrying common records on its app's own channel", async () => {
    const { token, keyId, key } = await registered();
    const body = JSON.stringify({ watermarks: {}, records: [{ id: "r1", type: "image/jpeg" }] });
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/photos/sync/exchange",
        headers: signed(token, keyId, key, { ...EXCHANGE, appId: "photos", body }),
        body,
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatch(/Drive channel only/);
  });

  it("never falls back to the device branch when its key is refused", async () => {
    const token = await mobileToken();
    const res = await handler(
      event({
        method: "GET",
        path: "/apps/starkeep-drive/deployment/settings",
        headers: { "X-Starkeep-User-Token": token, "X-Starkeep-Key-Id": "f".repeat(64) },
      }),
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("passes the gate for its attested app's public links", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "GET",
        path: "/apps/photos/data/public-shares",
        headers: signed(token, keyId, key, {
          method: "GET",
          appId: "photos",
          subPath: "/data/public-shares",
        }),
      }),
      context,
    );
    // Past the gate: the listing reached the database.
    expect(res.statusCode).toBe(500);
  });

  it("refuses public links on Drive's channel, which its key may sync on", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "GET",
        path: "/apps/starkeep-drive/data/public-shares",
        headers: signed(token, keyId, key, { method: "GET", subPath: "/data/public-shares" }),
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toContain("photos's public links only");
  });

  it("refuses a route outside the sync allowlist", async () => {
    const { token, keyId, key } = await registered();
    const res = await handler(
      event({
        method: "DELETE",
        path: "/apps/starkeep-drive/data/records/r1",
        headers: signed(token, keyId, key, { method: "DELETE", subPath: "/data/records/r1" }),
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
  });

  it("refuses a key, on either channel, once the app's mobile_app is false", async () => {
    const { token, keyId, key } = await registered();
    // Clearing mobile_app deletes the identity row in the same transaction.
    identities = [];
    for (const appId of ["starkeep-drive", "photos"]) {
      const res = await handler(
        event({
          method: "POST",
          path: `/apps/${appId}/sync/exchange`,
          headers: signed(token, keyId, key, { ...EXCHANGE, appId }),
          body: "{}",
        }),
        context,
      );
      expect(res.statusCode, appId).toBe(403);
      expect(errorOf(res)).toMatch(/no longer registered/);
    }
  });

  it("stops at once when the app's mobile build is unregistered", async () => {
    const { token, keyId, key } = await registered();
    identities = [];
    const res = await handler(
      event({
        method: "POST",
        path: "/apps/starkeep-drive/sync/exchange",
        headers: signed(token, keyId, key, EXCHANGE),
        body: "{}",
      }),
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatch(/no longer registered/);
  });
});

describe("a phone whose member may not use its app", () => {
  const REFUSED = {
    error: "This account cannot use Photos on this cloud.",
    code: "APP_NOT_ALLOWED",
  };
  const BODY = JSON.stringify({ records: [{ id: "img-1", type: "image/jpeg" }] });
  const exchange = (token: string, keyId: string, key: KeyPair, appId: string, body = "{}") =>
    handler(
      event({
        method: "POST",
        path: `/apps/${appId}/sync/exchange`,
        headers: signed(token, keyId, key, {
          method: "POST",
          subPath: "/sync/exchange",
          body,
          appId,
        }),
        body,
      }),
      context,
    );

  it("registers no key, and the same phone registers once the app is back", async () => {
    accountApps = () => onlyApps("planner");
    const token = await mobileToken();
    const refused = await register(token);
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual(REFUSED);
    expect(parameters.size).toBe(0);
    accountApps = () => onlyApps("planner", "photos");
    __resetAccountAppsForTests();
    expect((await register(token, { key: refused.key })).status).toBe(200);
  });

  // The phone syncs the member's files on Drive's channel as the app that
  // attested its key, so the app decides there too. Its key and its token
  // stay, so it syncs again with no new sign-in (ACCESS-268).
  it("is refused on both channels, and syncs again with the same key once the app is back", async () => {
    const token = await mobileToken();
    const { body, key } = await register(token);
    const keyId = body.keyId as string;
    accountApps = () => onlyApps();
    __resetAccountAppsForTests();
    stsMock.resetHistory();
    for (const [appId, sent] of [
      ["starkeep-drive", BODY],
      ["photos", "{}"],
    ] as const) {
      const res = await exchange(token, keyId, key, appId, sent);
      expect(res.statusCode, appId).toBe(403);
      expect(JSON.parse(res.body), appId).toEqual(REFUSED);
    }
    accountApps = () => onlyApps("photos");
    __resetAccountAppsForTests();
    for (const appId of ["starkeep-drive", "photos"])
      expect((await exchange(token, keyId, key, appId)).statusCode, appId).toBe(500);
  });

  it("is asked to try again while the cloud cannot check", async () => {
    const token = await mobileToken();
    const { body, key } = await register(token);
    accountApps = () => {
      throw new Error("Connection terminated unexpectedly");
    };
    __resetAccountAppsForTests();
    for (const appId of ["starkeep-drive", "photos"]) {
      const res = await exchange(token, body.keyId as string, key, appId);
      expect(res.statusCode, appId).toBe(503);
      expect(JSON.parse(res.body).code, appId).toBe("ACCOUNT_APPS_UNAVAILABLE");
    }
    const again = await register(token, { key });
    expect(again.status).toBe(503);
    expect(again.body.code).toBe("ACCOUNT_APPS_UNAVAILABLE");
  });
});

describe("a mobile-client token without a key", () => {
  it("is refused on the device branch, whose client differs", async () => {
    process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "device-client";
    try {
      const res = await handler(
        event({
          method: "POST",
          path: "/apps/starkeep-drive/sync/exchange",
          headers: { "X-Starkeep-User-Token": await mobileToken() },
          body: "{}",
        }),
        context,
      );
      expect(res.statusCode).toBe(401);
    } finally {
      delete process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID;
    }
  });
});

// STA-353: a phone app's notice ticket, after the mobile branch's admission.
describe("a phone app's notice ticket", () => {
  const TICKET = { method: "POST", subPath: "/push/ticket", body: "{}" };
  const PUSH_ENV = {
    STARKEEP_STACK_PREFIX: "teststack",
    STARKEEP_PUSH_ENDPOINT: "a1b2c3-ats.iot.us-east-1.amazonaws.com",
    STARKEEP_PUSH_AUTHORIZER: "teststack-push",
    STARKEEP_PUSH_TICKET_KEY: "ticket-key",
  };

  beforeEach(() => {
    Object.assign(process.env, PUSH_ENV);
  });
  afterEach(() => {
    for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
  });

  async function registered(over: Record<string, unknown> = {}) {
    const token = await mobileToken(over);
    const { body, key } = await register(token);
    return { token, keyId: body.keyId as string, key };
  }

  function ask(headers: Record<string, string>, appId = "starkeep-drive") {
    return handler(
      event({ method: "POST", path: `/apps/${appId}/push/ticket`, headers, body: "{}" }),
      context,
    );
  }

  function exchange(headers: Record<string, string>) {
    return handler(
      event({ method: "POST", path: "/apps/starkeep-drive/sync/exchange", headers, body: "{}" }),
      context,
    );
  }

  it("is refused once the member may not use the app, as the exchange is (ACCESS-275)", async () => {
    const { token, keyId, key } = await registered();
    accountApps = () => onlyApps("planner");
    __resetAccountAppsForTests();
    const res = await ask(signed(token, keyId, key, TICKET));
    expect(res.statusCode, res.body).toBe(403);
    expect((JSON.parse(res.body) as { code: string }).code).toBe("APP_NOT_ALLOWED");
  });

  it.each([["with compute"], ["as a mobile-only registration"]])(
    "names Drive's channel and the app's own channel of the member's library, for an app %s (ACCESS-412)",
    async () => {
      // Both registrations hold the app's credential parameter, which is all
      // the ticket route checks for the app's channel.
      const { token, keyId, key } = await registered({ sub: "user-a" });
      const res = await ask(signed(token, keyId, key, TICKET));
      expect(res.statusCode, res.body).toBe(200);
      const answer = JSON.parse(res.body) as { channels: string[]; ticket: string };
      expect(answer.channels).toEqual(["starkeep-drive", "photos"]);
      const payload = JSON.parse(
        Buffer.from(answer.ticket.split(".")[0]!, "base64url").toString("utf8"),
      ) as { lib: string; ch: string[] };
      expect(payload.lib).toBe("user-a");
      expect(payload.ch).toEqual(["starkeep-drive", "photos"]);
    },
  );

  it("names the same channels when asked under the app's own path", async () => {
    const { token, keyId, key } = await registered();
    const res = await ask(signed(token, keyId, key, { ...TICKET, appId: "photos" }), "photos");
    expect((JSON.parse(res.body) as { channels: string[] }).channels).toEqual([
      "starkeep-drive",
      "photos",
    ]);
  });

  it("is refused for a bad key signature, as the exchange is (ACCESS-414)", async () => {
    const { token, keyId, key } = await registered();
    const ticketHeaders = signed(token, keyId, key, { ...TICKET, body: '{"other":1}' });
    const exchangeHeaders = signed(token, keyId, key, {
      method: "POST",
      subPath: "/sync/exchange",
      body: '{"other":1}',
    });
    const [ticket, sync] = [await ask(ticketHeaders), await exchange(exchangeHeaders)];
    expect(ticket.statusCode).toBe(401);
    expect(sync.statusCode).toBe(401);
    expect(errorOf(ticket)).toBe(errorOf(sync));
  });

  it("is refused for another member's key, as the exchange is (ACCESS-414)", async () => {
    const { keyId, key } = await registered();
    const other = await mobileToken({ sub: "user-b" });
    const ticket = await ask(signed(other, keyId, key, TICKET));
    const sync = await exchange(
      signed(other, keyId, key, { method: "POST", subPath: "/sync/exchange", body: "{}" }),
    );
    expect(ticket.statusCode).toBe(401);
    expect(errorOf(ticket)).toBe(errorOf(sync));
  });

  it("never outlives the phone's token (ACCESS-419)", async () => {
    const tokenExp = Math.floor(Date.now() / 1000) + 600;
    const { token, keyId, key } = await registered({ exp: tokenExp });
    const res = await ask(signed(token, keyId, key, TICKET));
    expect((JSON.parse(res.body) as { exp: number }).exp).toBe(tokenExp);
  });

  it("is refused once a member with all apps loses common data, as the exchange is (ACCESS-419)", async () => {
    const { keyId, key } = await registered();
    const outside = await mobileToken({ "cognito:groups": ["other"] });
    const ticket = await ask(signed(outside, keyId, key, TICKET));
    const sync = await exchange(
      signed(outside, keyId, key, { method: "POST", subPath: "/sync/exchange", body: "{}" }),
    );
    expect(ticket.statusCode).toBe(403);
    expect(JSON.parse(ticket.body)).toMatchObject({ code: "APP_NOT_ALLOWED" });
    expect(sync.statusCode).toBe(403);
    expect(JSON.parse(sync.body)).toMatchObject({ code: "NO_COMMON_DATA" });
  });

  it("leaves Drive's channel out for a member without common data (ACCESS-531)", async () => {
    const { keyId, key } = await registered();
    accountApps = () => onlyApps("photos");
    __resetAccountAppsForTests();
    const token = await mobileToken({ "cognito:groups": [] });
    for (const appId of ["starkeep-drive", "photos"]) {
      const res = await ask(signed(token, keyId, key, { ...TICKET, appId }), appId);
      expect(res.statusCode, res.body).toBe(200);
      const answer = JSON.parse(res.body) as { channels: string[]; ticket: string };
      expect(answer.channels).toEqual(["photos"]);
      const payload = Buffer.from(answer.ticket.split(".")[0]!, "base64url").toString("utf8");
      expect(JSON.parse(payload)).toMatchObject({ ch: ["photos"] });
    }
  });

  it("decrypts no stored secret", async () => {
    const { token, keyId, key } = await registered();
    const res = await ask(signed(token, keyId, key, TICKET));
    expect((JSON.parse(res.body) as { channels: string[] }).channels).toContain("photos");
    const reads = ssmMock.commandCalls(GetParameterCommand).map((call) => call.args[0].input);
    expect(reads.map((read) => read.Name)).toContain("/teststack/app-creds/photos");
    expect(reads.filter((read) => read.WithDecryption)).toEqual([]);
  });

  it("no longer names the app's channel once the cloud no longer holds the app (ACCESS-421)", async () => {
    const { token, keyId, key } = await registered();
    ssmMock
      .on(GetParameterCommand, { Name: "/teststack/app-creds/photos" })
      .rejects(new ParameterNotFound({ message: "not found", $metadata: {} }));
    const res = await ask(signed(token, keyId, key, TICKET));
    expect(res.statusCode, res.body).toBe(200);
    expect((JSON.parse(res.body) as { channels: string[] }).channels).toEqual(["starkeep-drive"]);
  });
});

// ---------------------------------------------------------------------------
// Emulators: refused by the ordinary build, accepted by a prepared test cloud's
// ---------------------------------------------------------------------------

const emulator = emulatorAuthority();
const EXCHANGE_PATH = "/apps/starkeep-drive/sync/exchange";

/** The proofs of the ordinary build, as the cloud's own `phone-proofs.ts` holds them. */
async function ordinaryProofs(): Promise<readonly PhoneProof[]> {
  const actual =
    await vi.importActual<typeof import("../src/phone-proofs.js")>("../src/phone-proofs.js");
  return actual.PHONE_PROOFS;
}

function trust(list: readonly PhoneProof[]): void {
  proofs.splice(0, proofs.length, ...list);
}

/** A signed exchange with a registered key: 500 once past the gate, as above. */
async function exchange(token: string, keyId: string, key: KeyPair) {
  const res = await handler(
    event({
      method: "POST",
      path: EXCHANGE_PATH,
      headers: signed(token, keyId, key, { method: "POST", subPath: "/sync/exchange", body: "{}" }),
      body: "{}",
    }),
    context,
  );
  return { status: res.statusCode, error: res.statusCode === 500 ? "" : errorOf(res) };
}

/** What a test run's shell holds, which an operator might update a live cloud from. */
const TEST_SHELL = {
  STARKEEP_AWS_TESTS: "1",
  STARKEEP_AWS_STACK_PREFIX: "sktestlive",
  STARKEEP_AWS_TEARDOWN: "none",
  STARKEEP_E2E_STATE_DIR: "/tmp/starkeep-e2e",
  STARKEEP_AWS_E2E_REGION: "us-west-2",
};

describe("an emulator's key on a live cloud (ACCESS-460)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    process.env.STACK_PREFIX = "teststack";
  });

  it("refuses the registration on a cloud whose operator made no mistake, and a prepared cloud's build accepts the same chain (ACCESS-460)", async () => {
    trust(await ordinaryProofs());
    const token = await mobileToken();
    const challenge = createHash("sha256").update(token).digest();
    const { chain, key } = emulator.chain({ challenge });
    const body = JSON.stringify({ chain: chain.map((c) => c.toString("base64")) });
    const post = () =>
      handler(
        event({
          method: "POST",
          path: "/apps/starkeep-drive/mobile/keys",
          headers: { "X-Starkeep-User-Token": token },
          body,
        }),
        context,
      );
    const refused = await post();
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused)).toBe("The attestation chain does not end at a Google root");
    expect(parameters.size).toBe(0);

    // The twin: the same chain passes once the emulator's proof is trusted,
    // so the refusal above comes from the list of proofs and nothing else.
    trust(EMULATOR_BUILD_PROOFS);
    const accepted = await post();
    expect(accepted.statusCode).toBe(200);
    const keyId = (JSON.parse(accepted.body) as { keyId: string }).keyId;
    const spki = key.publicKey.export({ type: "spki", format: "der" });
    expect(keyId).toBe(createHash("sha256").update(spki).digest("hex"));
    expect([...parameters.keys()]).toEqual([`/teststack/platform/mobile-keys/emulator/${keyId}`]);
  });

  it("refuses the registration and every request of a copied key when every setting of a prepared cloud was copied onto it (ACCESS-460)", async () => {
    // A prepared cloud's records: an emulator's key the prepared build accepted.
    trust(EMULATOR_BUILD_PROOFS);
    const token = await mobileToken();
    const first = await register(token, {}, emulator);
    expect(first.status).toBe(200);
    const keyId = first.body.keyId as string;
    expect((await exchange(token, keyId, first.key)).status).toBe(500);

    // The live cloud, with the prepared cloud's parameters and a test run's
    // variables copied onto it, runs the ordinary build.
    for (const [name, value] of Object.entries(TEST_SHELL)) vi.stubEnv(name, value);
    resetMobileKeyCaches();
    trust(await ordinaryProofs());
    expect(await exchange(token, keyId, first.key)).toEqual({
      status: 401,
      error: "Unknown key for this user",
    });
    const before = new Map(parameters);
    const again = await register(token, {}, emulator);
    expect(again.status).toBe(403);
    expect(parameters).toEqual(before);
  });

  it("refuses the registration on a live cloud whose prefix starts with sktest, alone and with a test run's variables (ACCESS-460)", async () => {
    trust(await ordinaryProofs());
    process.env.STACK_PREFIX = "sktestlive";
    expect((await register(await mobileToken(), {}, emulator)).status).toBe(403);
    for (const [name, value] of Object.entries(TEST_SHELL)) vi.stubEnv(name, value);
    expect((await register(await mobileToken(), {}, emulator)).status).toBe(403);
    expect(parameters.size).toBe(0);
  });
});

describe("an emulator on a test cloud prepared for emulators (APP-DEV-461)", () => {
  beforeEach(() => trust(EMULATOR_BUILD_PROOFS));

  it("registers an emulator's key and passes the gate with it", async () => {
    const token = await mobileToken();
    const { status, body, key } = await register(token, {}, emulator);
    expect(status).toBe(200);
    expect(body.appId).toBe("photos");
    expect((await exchange(token, body.keyId as string, key)).status).toBe(500);
  });

  type Registration = Parameters<typeof register>;
  const faults: Array<
    [string, { token?: Record<string, unknown>; claims?: Registration[1]; from?: Registration[2] }]
  > = [
    ["a challenge made for another sign-in", { claims: { challenge: Buffer.alloc(32, 9) } }],
    [
      "a package name that no registered phone app declares",
      { claims: { packageName: "com.evil.photos" } },
    ],
    [
      "a signing certificate that the app's manifest does not list",
      { claims: { certDigests: ["ab".repeat(32)] } },
    ],
    ["a token from a computer's sign-in", { token: { aud: "device-client" } }],
    ["an account that has no common data on the test cloud", { token: { "cognito:groups": [] } }],
    [
      "a certificate chain from a root that the test cloud does not know",
      { from: testAuthority("Unknown Root") },
    ],
  ];

  it("refuses an emulator's key with any fault that does not concern the hardware, and nothing syncs with it (APP-DEV-461)", async () => {
    for (const [fault, { token: over, claims, from }] of faults) {
      const token = await mobileToken(over);
      const { status, key } = await register(token, claims, from ?? emulator);
      expect([401, 403], fault).toContain(status);
      expect(parameters.size, fault).toBe(0);
      const spki = key.publicKey.export({ type: "spki", format: "der" });
      const keyId = createHash("sha256").update(spki).digest("hex");
      expect([401, 403], fault).toContain((await exchange(token, keyId, key)).status);
    }
  });
});
