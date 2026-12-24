/**
 * The broker's browser branch (STA-95): an app's server registers a browser's
 * key for the signed-in member, and the browser then signs its exchanges with
 * it beside the app's session cookie.
 *
 * Same harness convention as `handler-mobile-key.test.ts`: the database is a
 * fake client that keeps `platform.browser_keys` in memory and throws on
 * anything else, so "gate passed" is observable as a 500 and "gate refused"
 * as a 401 or 403.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { signRequest } from "@starkeep/app-client";
import { BROWSER_KEY_IDLE_LIFETIME_MS, mobileSignedMessage } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { installUserTokenFixture, mintTestUserToken, TEST_USER_ID } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { ACCOUNT_APPS, onlyApps } from "./fake-dsql.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const ORIGIN_SECRET = "o".repeat(40);
const EXCHANGE_BODY = "{}";

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];

/** `platform.browser_keys`, by key id. */
let keys: Map<string, Record<string, unknown>>;
/** Statements past the gate: anything but `platform.browser_keys` and the registry. */
let pastGate: string[];
/** Each installed app's manifest in `platform.app_registry`, as the installer stores it. */
let registry: Map<string, string>;
/** What the read of the member's apps answers: no stored choice unless a test sets one. */
let accountApps: () => Record<string, unknown>[];
const OFFLINE_MANIFEST = JSON.stringify({ infraRequirements: { offline: { replica: true } } });

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "fake.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.HMAC_CACHE_TTL_MS = "0";
  process.env.STARKEEP_ORIGIN_SECRET = ORIGIN_SECRET;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  await installUserTokenFixture();
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
});

/** Just enough of DSQL for the statements `browser-keys.ts` sends. */
function browserKeysQuery(
  text: string,
  values: unknown[] = [],
): { rows: Record<string, unknown>[] } {
  if (ACCOUNT_APPS.test(text)) return { rows: accountApps() };
  if (text.startsWith('select "name" from "platform"."app_registry"')) {
    return { rows: [{ name: "Photos" }] };
  }
  if (text.startsWith("select") && text.includes('"platform"."app_registry"')) {
    const manifest = registry.get(String(values[0]));
    return { rows: manifest === undefined ? [] : [{ manifest }] };
  }
  if (!text.includes('"platform"."browser_keys"')) {
    pastGate.push(text);
    throw new Error("past the gate: the database was reached");
  }
  if (text.startsWith("insert")) {
    const cols = /\(([^)]*)\) values/
      .exec(text)![1]!
      .split(", ")
      .map((c) => c.replace(/"/g, ""));
    const row = Object.fromEntries(cols.map((c, i) => [c, values[i]]));
    if (!keys.has(String(row.key_id))) keys.set(String(row.key_id), row);
    return { rows: [] };
  }
  if (text.startsWith("select")) {
    const row = keys.get(String(values[0]));
    return { rows: row ? [{ ...row }] : [] };
  }
  if (text.startsWith("update")) {
    const row = keys.get(String(values[1]));
    if (row) row.last_used_at_ms = values[0];
    return { rows: [] };
  }
  if (text.startsWith("delete") && text.includes('"user_id" = $1')) {
    for (const [id, row] of keys) {
      if (
        row.user_id === values[0] &&
        row.app_id === values[1] &&
        Number(row.last_used_at_ms) <= Number(values[2])
      ) {
        keys.delete(id);
      }
    }
    return { rows: [] };
  }
  if (text.startsWith("delete")) {
    keys.delete(String(values[0]));
    return { rows: [] };
  }
  throw new Error(`unexpected statement: ${text}`);
}

beforeEach(() => {
  keys = new Map();
  pastGate = [];
  accountApps = () => [];
  registry = new Map(["photos", "notes", "dice"].map((app) => [app, OFFLINE_MANIFEST]));
  setDbFactory({
    createClient: async () => ({
      async query(text: string, values?: unknown[]) {
        return browserKeysQuery(text, values);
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
    const app = /^\/teststack\/app-creds\/([a-z0-9-]+)$/.exec(input.Name)?.[1];
    if (app) return { Parameter: { Value: JSON.stringify({ hmacSecret: `${app}-secret` }) } };
    throw new ParameterNotFound({ message: "not found", $metadata: {} });
  });
});

function memberToken(over: Record<string, unknown> = {}): Promise<string> {
  return mintTestUserToken({ "cognito:groups": ["starkeep-users"], ...over });
}

function newKey(): { privateKey: KeyObject; spki: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey,
    spki: der.toString("base64"),
    keyId: createHash("sha256").update(der).digest("hex"),
  };
}

const NO_COMMON_DATA = {
  error: "This account has no common data on this cloud",
  code: "NO_COMMON_DATA",
};

function errorOf(res: { body: string }): string {
  return (JSON.parse(res.body) as { error: string }).error;
}

/** The app's server registers `spki` for the member behind `token`. */
async function register(appId: string, token: string, spki: string) {
  const body = JSON.stringify({ publicKey: spki });
  const headers = signRequest({
    appId,
    hmacSecret: `${appId}-secret`,
    method: "POST",
    path: "/browser/keys",
    body,
  });
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}/browser/keys`,
    requestContext: { http: { method: "POST" } },
    headers: { ...headers, "X-Starkeep-User-Token": token },
    body,
  };
  return handler(event, context);
}

interface ExchangeOpts {
  appId?: string;
  channel?: string;
  /** The channel the signature names, when it differs from `channel`. */
  signedChannel?: string;
  cookie?: string;
  hostMode?: "own" | "shared";
  ts?: number;
  origin?: string | null;
  site?: string;
  body?: string;
  subPath?: string;
}

/** A browser's signed exchange, as it arrives through CloudFront. */
function exchange(key: ReturnType<typeof newKey>, token: string, opts: ExchangeOpts = {}) {
  const appId = opts.appId ?? "photos";
  const subPath = opts.subPath ?? "/sync/exchange";
  const ts = opts.ts ?? Date.now();
  const body = opts.body ?? EXCHANGE_BODY;
  const channelApp = opts.signedChannel ?? opts.channel ?? appId;
  const message = mobileSignedMessage(channelApp, "POST", subPath, ts, Buffer.from(body));
  const mode = opts.hostMode ?? "shared";
  const headers: Record<string, string> = {
    "x-starkeep-browser-key-id": key.keyId,
    "x-starkeep-key-sig": sign("sha256", message, {
      key: key.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64"),
    "x-starkeep-app-ts": String(ts),
    "x-starkeep-host-mode": mode,
    ...SYNC_HEADERS,
    "sec-fetch-site": opts.site ?? "same-origin",
    "sec-fetch-mode": "cors",
  };
  if (opts.origin !== null) headers["x-starkeep-origin"] = opts.origin ?? ORIGIN_SECRET;
  if (opts.channel) headers["x-starkeep-sync-channel"] = opts.channel;
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}${subPath}`,
    requestContext: { http: { method: "POST" } },
    headers,
    cookies: [opts.cookie ?? `${mode === "own" ? "__Host-" : ""}sk_token=${token}`],
    body,
  };
  return handler(event, context);
}

async function registered(appId = "photos") {
  const token = await memberToken();
  const key = newKey();
  const res = await register(appId, token, key.spki);
  expect(res.statusCode).toBe(200);
  return { token, key };
}

describe("registering a browser key", () => {
  it("stores the key for the member and the app whose server signed", async () => {
    const token = await memberToken();
    const key = newKey();
    const res = await register("photos", token, key.spki);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ keyId: key.keyId });
    expect(keys.get(key.keyId)).toMatchObject({ user_id: "test-user", app_id: "photos" });
  });

  it("registers the same key again for the same member and app", async () => {
    const token = await memberToken();
    const key = newKey();
    await register("photos", token, key.spki);
    expect((await register("photos", token, key.spki)).statusCode).toBe(200);
  });

  it("refuses a key that another member or another app holds", async () => {
    const key = newKey();
    await register("photos", await memberToken(), key.spki);
    const otherMember = await register("photos", await memberToken({ sub: "user-b" }), key.spki);
    expect(otherMember.statusCode).toBe(409);
    const otherApp = await register("dice", await memberToken(), key.spki);
    expect(otherApp.statusCode).toBe(409);
    expect(keys.get(key.keyId)).toMatchObject({ user_id: "test-user", app_id: "photos" });
  });

  it("refuses a key that is not an ECDSA P-256 public key", async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const ed = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    for (const spki of [ed, "not-a-key", ""]) {
      expect((await register("photos", await memberToken(), spki)).statusCode).toBe(400);
    }
    expect(keys.size).toBe(0);
  });

  it("refuses a request without the app's signature", async () => {
    const event: APIGatewayEvent = {
      rawPath: "/apps/photos/browser/keys",
      requestContext: { http: { method: "POST" } },
      headers: { "X-Starkeep-User-Token": await memberToken() },
      body: JSON.stringify({ publicKey: newKey().spki }),
    };
    expect((await handler(event, context)).statusCode).toBe(401);
    expect(keys.size).toBe(0);
  });

  it("asks an account without common data for the app alone", async () => {
    const token = await memberToken({ "cognito:groups": [] });
    const refused = await register("photos", token, newKey().spki);
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused)).toBe("This account cannot use Photos on this cloud.");
    expect(keys.size).toBe(0);
    accountApps = () => onlyApps("photos");
    __resetAccountAppsForTests();
    expect((await register("photos", token, newKey().spki)).statusCode).toBe(200);
  });

  it("refuses a key for an app whose installed manifest asks for no offline copy (ACCESS-258)", async () => {
    const token = await memberToken();
    registry.set("photos", JSON.stringify({ infraRequirements: { offline: { replica: false } } }));
    const res = await register("photos", token, newKey().spki);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toBe("This app keeps no offline copy");
    expect(keys.size).toBe(0);
  });

  it("reads the flag from the registry at each registration (ACCESS-258)", async () => {
    const token = await memberToken();
    registry.set("photos", JSON.stringify({ infraRequirements: {} }));
    const key = newKey();
    const res = await register("photos", token, key.spki);
    expect(res.statusCode).toBe(403);
    registry.set("photos", OFFLINE_MANIFEST);
    expect((await register("photos", token, key.spki)).statusCode).toBe(200);
  });

  it("refuses a key for an app the registry does not list (ACCESS-258)", async () => {
    const token = await memberToken();
    registry.delete("photos");
    expect((await register("photos", token, newKey().spki)).statusCode).toBe(403);
    expect(keys.size).toBe(0);
  });

  it("registers no key for Drive", async () => {
    expect((await register("starkeep-drive", await memberToken(), newKey().spki)).statusCode).toBe(
      404,
    );
  });

  it("sweeps the member's expired keys for the app", async () => {
    const token = await memberToken();
    const stale = newKey();
    await register("photos", token, stale.spki);
    keys.get(stale.keyId)!.last_used_at_ms = Date.now() - BROWSER_KEY_IDLE_LIFETIME_MS - 1;
    await register("photos", token, newKey().spki);
    expect(keys.has(stale.keyId)).toBe(false);
  });
});

describe("a browser's signed exchange", () => {
  it("passes the gate on the app's own channel", async () => {
    const { token, key } = await registered();
    const res = await exchange(key, token);
    // Past the gate: the exchange reached the database, and nothing else failed.
    expect(res.statusCode).toBe(500);
    expect(pastGate).not.toEqual([]);
  });

  it("passes the gate on Drive's channel when the header names it", async () => {
    const { token, key } = await registered();
    expect((await exchange(key, token, { channel: "starkeep-drive" })).statusCode).toBe(500);
    expect(pastGate).not.toEqual([]);
  });

  it("reads __Host-sk_token on an own address, and ignores the plain name there", async () => {
    const { token, key } = await registered();
    expect((await exchange(key, token, { hostMode: "own" })).statusCode).toBe(500);
    expect(pastGate).not.toEqual([]);
    const planted = await exchange(key, token, { hostMode: "own", cookie: `sk_token=${token}` });
    expect(planted.statusCode).toBe(401);
  });

  it("refuses a request that skipped CloudFront or carries a wrong origin secret", async () => {
    const { token, key } = await registered();
    for (const origin of [null, "wrong".repeat(10)]) {
      const res = await exchange(key, token, { origin });
      expect(res.statusCode).toBe(403);
    }
  });

  it("refuses a request from another site's page", async () => {
    const { token, key } = await registered();
    for (const site of ["same-site", "cross-site"]) {
      expect((await exchange(key, token, { site })).statusCode, site).toBe(403);
    }
  });

  it("refuses without a live session cookie", async () => {
    const { key } = await registered();
    expect((await exchange(key, "", { cookie: "other=1" })).statusCode).toBe(401);
    const expired = await memberToken({ exp: Math.floor(Date.now() / 1000) - 60 });
    expect((await exchange(key, expired)).statusCode).toBe(401);
  });

  // "Disable" and "Sign out all devices" delete the keys, and an open copy
  // registers its key again while the member's last ID token lives.
  it("ends with the member's last ID token on both channels, and the key registers no more (ACCESS-244)", async () => {
    const signedOutAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: signedOutAt });
    try {
      const last = await memberToken({ exp: Math.floor(signedOutAt / 1000) + 3600 });
      const key = newKey();
      const channels = [{}, { channel: "starkeep-drive" }];
      expect((await register("photos", last, key.spki)).statusCode).toBe(200);
      vi.setSystemTime(signedOutAt + 59 * 60_000);
      for (const channel of channels) {
        pastGate = [];
        await exchange(key, last, channel);
        expect(pastGate, JSON.stringify(channel)).not.toEqual([]);
      }

      vi.setSystemTime(signedOutAt + 60 * 60_000);
      pastGate = [];
      for (const channel of channels) {
        const res = await exchange(key, last, channel);
        expect(res.statusCode, JSON.stringify(channel)).toBe(401);
        expect(errorOf(res)).toBe("Not signed in");
      }
      const again = await register("photos", last, key.spki);
      expect(again.statusCode).toBe(401);
      expect(errorOf(again)).toContain("Invalid or expired end-user token");
      expect(pastGate).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("of a member who lost common data, with the key kept", () => {
    const lost = () => memberToken({ "cognito:groups": [] });
    /** The cloud operator's choice, made before the box was cleared. */
    const choose = (...apps: string[]) => {
      accountApps = () => onlyApps(...apps);
      __resetAccountAppsForTests();
    };

    it("is forbidden on either channel for an app that nobody chose (ACCESS-512)", async () => {
      const { key } = await registered();
      const own = await exchange(key, await lost());
      expect(own.statusCode).toBe(403);
      expect(JSON.parse(own.body)).toEqual({
        error: "This account cannot use Photos on this cloud.",
        code: "APP_NOT_ALLOWED",
      });
      const drive = await exchange(key, await lost(), { channel: "starkeep-drive" });
      expect(drive.statusCode).toBe(403);
      expect(JSON.parse(drive.body)).toEqual(NO_COMMON_DATA);
      expect(pastGate).toEqual([]);
    });

    it("passes on the app's own channel alone for a chosen app (ACCESS-527)", async () => {
      const { key } = await registered();
      choose("photos");
      await exchange(key, await lost());
      expect(pastGate).not.toEqual([]);
      pastGate = [];
      const drive = await exchange(key, await lost(), { channel: "starkeep-drive" });
      expect(drive.statusCode).toBe(403);
      expect(JSON.parse(drive.body)).toEqual(NO_COMMON_DATA);
      expect(pastGate).toEqual([]);
    });

    // An older admin-web deletes the member's keys when it clears the box. A
    // copy that got a 401 on Drive's channel would report a sign-out.
    it("is forbidden on Drive's channel also without the key (ACCESS-512)", async () => {
      const { key } = await registered();
      keys.clear();
      const res = await exchange(key, await lost(), { channel: "starkeep-drive" });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body)).toEqual(NO_COMMON_DATA);
    });
  });

  it("refuses common records and labels on the app's own channel", async () => {
    const { token, key } = await registered();
    for (const body of ['{"records":[{"id":"r1"}]}', '{"labels":[{"id":"l1"}]}']) {
      const res = await exchange(key, token, { body });
      expect(res.statusCode, body).toBe(403);
      expect(errorOf(res), body).toMatch(/Drive channel only/);
    }
  });

  it("refuses another member's session with this key", async () => {
    const { key } = await registered();
    const res = await exchange(key, await memberToken({ sub: "user-b" }));
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Unknown key for this session");
  });

  it("forbids the member's key under another app's mount (ACCESS-242)", async () => {
    const { token, key } = await registered("photos");
    const res = await exchange(key, token, { appId: "dice" });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toBe("This key belongs to another app");
  });

  it("answers another member's key under another app's mount as an unknown key", async () => {
    const { key } = await registered("photos");
    const res = await exchange(key, await memberToken({ sub: "user-b" }), { appId: "dice" });
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toBe("Unknown key for this session");
  });

  it("refuses a signature over another channel, so a request cannot move channels", async () => {
    const { token, key } = await registered();
    const moved = await exchange(key, token, {
      channel: "starkeep-drive",
      signedChannel: "photos",
    });
    expect(moved.statusCode).toBe(401);
    expect(errorOf(moved)).toMatch(/signature/);
  });

  it("forbids a channel header that names any app but Drive (ACCESS-242)", async () => {
    const { token, key } = await registered();
    expect((await exchange(key, token, { channel: "dice" })).statusCode).toBe(403);
  });

  it("refuses a stale timestamp and a body the key did not sign", async () => {
    const { token, key } = await registered();
    expect((await exchange(key, token, { ts: Date.now() - 10 * 60_000 })).statusCode).toBe(401);
    const res = await handler(
      {
        rawPath: "/apps/photos/sync/exchange",
        requestContext: { http: { method: "POST" } },
        headers: {
          ...SYNC_HEADERS,
          "x-starkeep-browser-key-id": key.keyId,
          "x-starkeep-key-sig": sign(
            "sha256",
            mobileSignedMessage("photos", "POST", "/sync/exchange", Date.now(), Buffer.from("{}")),
            { key: key.privateKey, dsaEncoding: "ieee-p1363" },
          ).toString("base64"),
          "x-starkeep-app-ts": String(Date.now()),
          "x-starkeep-host-mode": "shared",
          "x-starkeep-origin": ORIGIN_SECRET,
        },
        cookies: [`sk_token=${token}`],
        body: '{"other":1}',
      },
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("refuses a DER signature, the mobile branch's encoding", async () => {
    const { token, key } = await registered();
    const ts = Date.now();
    const message = mobileSignedMessage("photos", "POST", "/sync/exchange", ts, Buffer.from("{}"));
    const res = await handler(
      {
        rawPath: "/apps/photos/sync/exchange",
        requestContext: { http: { method: "POST" } },
        headers: {
          ...SYNC_HEADERS,
          "x-starkeep-browser-key-id": key.keyId,
          "x-starkeep-key-sig": sign("sha256", message, key.privateKey).toString("base64"),
          "x-starkeep-app-ts": String(ts),
          "x-starkeep-host-mode": "shared",
          "x-starkeep-origin": ORIGIN_SECRET,
        },
        cookies: [`sk_token=${token}`],
        body: "{}",
      },
      context,
    );
    expect(res.statusCode).toBe(401);
  });

  it("signs nothing but the sync exchange and its notice ticket", async () => {
    const { token, key } = await registered();
    const res = await exchange(key, token, { subPath: "/data/rows" });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toBe("A browser key signs sync exchanges and notice tickets only");
  });

  it("refuses an unknown key and a key that went idle too long", async () => {
    const { token, key } = await registered();
    expect((await exchange(newKey(), token)).statusCode).toBe(401);
    keys.get(key.keyId)!.last_used_at_ms = Date.now() - BROWSER_KEY_IDLE_LIFETIME_MS - 1;
    expect((await exchange(key, token)).statusCode).toBe(401);
    expect(keys.has(key.keyId)).toBe(false);
  });

  it("renews a key's idle clock at most once an hour", async () => {
    const { token, key } = await registered();
    const earlier = Date.now() - 2 * 60 * 60 * 1000;
    keys.get(key.keyId)!.last_used_at_ms = earlier;
    await exchange(key, token);
    expect(Number(keys.get(key.keyId)!.last_used_at_ms)).toBeGreaterThan(earlier);
    const recent = Date.now() - 60_000;
    keys.get(key.keyId)!.last_used_at_ms = recent;
    await exchange(key, token);
    expect(keys.get(key.keyId)!.last_used_at_ms).toBe(recent);
  });
});

// STA-353: a browser copy's notice ticket, after the browser branch's admission.
describe("a browser copy's notice ticket", () => {
  const PUSH_ENV = {
    STARKEEP_STACK_PREFIX: "teststack",
    STARKEEP_PUSH_ENDPOINT: "a1b2c3-ats.iot.us-east-1.amazonaws.com",
    STARKEEP_PUSH_AUTHORIZER: "teststack-push",
    STARKEEP_PUSH_TICKET_KEY: "ticket-key",
  };
  const TICKET = { subPath: "/push/ticket" };

  beforeEach(() => {
    Object.assign(process.env, PUSH_ENV);
  });
  afterEach(() => {
    for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
  });

  function payloadOf(ticket: string): { lib: string; ch: string[]; exp: number } {
    return JSON.parse(Buffer.from(ticket.split(".")[0]!, "base64url").toString("utf8")) as {
      lib: string;
      ch: string[];
      exp: number;
    };
  }

  it("names Drive's channel and the app's own channel of the member's library (ACCESS-413)", async () => {
    const { token, key } = await registered("photos");
    const res = await exchange(key, token, TICKET);
    expect(res.statusCode, res.body).toBe(200);
    const answer = JSON.parse(res.body) as { channels: string[]; ticket: string };
    expect(answer.channels).toEqual(["starkeep-drive", "photos"]);
    expect(payloadOf(answer.ticket)).toMatchObject({
      lib: TEST_USER_ID,
      ch: ["starkeep-drive", "photos"],
    });
  });

  it("names the same channels when the request names Drive's channel", async () => {
    const { token, key } = await registered("photos");
    const res = await exchange(key, token, { ...TICKET, channel: "starkeep-drive" });
    expect((JSON.parse(res.body) as { channels: string[] }).channels).toEqual([
      "starkeep-drive",
      "photos",
    ]);
  });

  it("is refused once the member may not use the app, as the exchange is (ACCESS-275)", async () => {
    const { token, key } = await registered("photos");
    accountApps = () => onlyApps("notes");
    __resetAccountAppsForTests();
    const res = await exchange(key, token, TICKET);
    expect(res.statusCode, res.body).toBe(403);
    expect((JSON.parse(res.body) as { code: string }).code).toBe("APP_NOT_ALLOWED");
  });

  it("never outlives the session it came from (ACCESS-420)", async () => {
    const sessionExp = Math.floor(Date.now() / 1000) + 600;
    const token = await memberToken({ exp: sessionExp });
    const key = newKey();
    expect((await register("photos", token, key.spki)).statusCode).toBe(200);
    const res = await exchange(key, token, TICKET);
    expect((JSON.parse(res.body) as { exp: number }).exp).toBe(sessionExp);
  });

  it("is refused once the session ends, as the exchange is (ACCESS-420)", async () => {
    const { key } = await registered("photos");
    const ended = await memberToken({ exp: Math.floor(Date.now() / 1000) - 10 });
    const ticket = await exchange(key, ended, TICKET);
    const sync = await exchange(key, ended);
    expect(ticket.statusCode).toBe(401);
    expect(errorOf(ticket)).toBe(errorOf(sync));
  });

  it.each([
    ["no member session", { cookie: "other=1" }],
    ["a key that another app registered", { appId: "dice" }],
    ["a request that skipped the cloud's own address", { origin: null }],
  ] as const)("is refused for %s, as the exchange is (ACCESS-414)", async (_name, opts) => {
    const { token, key } = await registered("photos");
    const ticket = await exchange(key, token, { ...TICKET, ...opts });
    const sync = await exchange(key, token, opts);
    expect(ticket.statusCode).toBeGreaterThanOrEqual(400);
    expect(ticket.statusCode).toBe(sync.statusCode);
    expect(errorOf(ticket)).toBe(errorOf(sync));
  });

  it("leaves Drive's channel out for a member without common data (ACCESS-531)", async () => {
    const { key } = await registered();
    accountApps = () => onlyApps("photos");
    __resetAccountAppsForTests();
    const token = await memberToken({ "cognito:groups": [] });
    for (const opts of [TICKET, { ...TICKET, channel: "starkeep-drive" }]) {
      const res = await exchange(key, token, opts);
      expect(res.statusCode, res.body).toBe(200);
      const answer = JSON.parse(res.body) as { channels: string[]; ticket: string };
      expect(answer.channels).toEqual(["photos"]);
      expect(payloadOf(answer.ticket).ch).toEqual(["photos"]);
    }
  });

  it("cannot turn a signed exchange into a ticket request", async () => {
    const { token, key } = await registered("photos");
    // The signature names /sync/exchange; the request names /push/ticket.
    const ts = Date.now();
    const message = mobileSignedMessage("photos", "POST", "/sync/exchange", ts, Buffer.from("{}"));
    const res = await handler(
      {
        rawPath: "/apps/photos/push/ticket",
        requestContext: { http: { method: "POST" } },
        headers: {
          ...SYNC_HEADERS,
          "x-starkeep-browser-key-id": key.keyId,
          "x-starkeep-key-sig": sign("sha256", message, {
            key: key.privateKey,
            dsaEncoding: "ieee-p1363",
          }).toString("base64"),
          "x-starkeep-app-ts": String(ts),
          "x-starkeep-host-mode": "shared",
          "x-starkeep-origin": ORIGIN_SECRET,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "cors",
        },
        cookies: [`sk_token=${token}`],
        body: "{}",
      },
      context,
    );
    expect(res.statusCode).toBe(401);
    expect(errorOf(res)).toMatch(/signature/);
  });

  it("answers 404 on a cloud without notices", async () => {
    for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
    const { token, key } = await registered("photos");
    expect((await exchange(key, token, TICKET)).statusCode).toBe(404);
  });
});

describe("a browser whose member may not use the app", () => {
  const REFUSED = {
    error: "This account cannot use Photos on this cloud.",
    code: "APP_NOT_ALLOWED",
  };
  const CHANNELS = [{}, { channel: "starkeep-drive" }];

  it("registers no key", async () => {
    accountApps = () => onlyApps("notes");
    const res = await register("photos", await memberToken(), newKey().spki);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual(REFUSED);
    expect(keys.size).toBe(0);
  });

  // The browser's key stays, so its waiting changes go out once the app is back (ACCESS-269).
  it("is refused on both channels before any read, and syncs with the same key once the app is back", async () => {
    const { token, key } = await registered();
    const stored = { ...keys.get(key.keyId) };
    accountApps = () => onlyApps("notes");
    __resetAccountAppsForTests();
    for (const channel of CHANNELS) {
      const res = await exchange(key, token, channel);
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body)).toEqual(REFUSED);
    }
    expect(pastGate).toEqual([]);
    expect(keys.get(key.keyId)).toEqual(stored);
    accountApps = () => onlyApps("notes", "photos");
    __resetAccountAppsForTests();
    for (const channel of CHANNELS)
      expect((await exchange(key, token, channel)).statusCode).toBe(500);
    expect(pastGate).not.toEqual([]);
  });

  it("is asked to try again while the cloud cannot check", async () => {
    const { token, key } = await registered();
    accountApps = () => {
      throw new Error("Connection terminated unexpectedly");
    };
    __resetAccountAppsForTests();
    for (const channel of CHANNELS) {
      const res = await exchange(key, token, channel);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe("ACCOUNT_APPS_UNAVAILABLE");
    }
  });
});
