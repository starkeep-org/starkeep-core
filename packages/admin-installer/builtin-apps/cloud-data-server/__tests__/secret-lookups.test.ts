/**
 * How often the cloud decrypts a stored secret. AWS bills each decryption, and
 * a read without one costs nothing.
 *
 * The clock stands still and moves by hand, so a test crosses the five minutes
 * that a copy of the function keeps a secret. The database answers nothing, so
 * a request past the gate ends in a 500, except an app's health check.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { FakeDsql } from "./fake-dsql.js";
import { StoredSecrets } from "../src/stored-secrets.js";
import { FakeParameterStore, secretAnswer } from "./parameter-store.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { testScope } from "./test-scope.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
mockClient(S3Client);

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const DEVICE_CLIENT_ID = "test-device-client";
const SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";
const LIFETIME_MS = 5 * 60_000;
const START = new Date("2027-01-01T12:00:00Z").getTime();

type HandlerModule = typeof import("../src/api-handler.js");
let handler: HandlerModule["handler"];
let signFileUrl: HandlerModule["signCommonDataCloudFrontUrl"];
let store: FakeParameterStore;

const credentialOf = (appId: string) => `/teststack/app-creds/${appId}`;
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "fake.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.CLOUDFRONT_SIGNING_PARAM = SIGNING_PARAM;
  delete process.env.HMAC_CACHE_TTL_MS;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = DEVICE_CLIENT_ID;
  const mod = await import("../src/api-handler.js");
  handler = mod.handler;
  signFileUrl = mod.signCommonDataCloudFrontUrl;
  mod.__setDatabaseClientFactoryForTests(new FakeDsql());
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  store = new FakeParameterStore();
  ssmMock.reset();
  store.install(ssmMock);
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).callsFake(async () => ({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

/** The status of an app's health check, signed with `hmacSecret`. */
async function signedStatus(appId: string, hmacSecret: string): Promise<number> {
  const headers = signRequest({ appId, hmacSecret, method: "GET", path: "/health" });
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}/health`,
    requestContext: { http: { method: "GET" } },
    headers,
  };
  return (await handler(event, context)).statusCode;
}

/** The answer to a signed-in computer's exchange on `appId`'s channel. */
async function computerExchange(appId: string): Promise<{ statusCode: number; body: string }> {
  const token = await mintTestUserToken({
    aud: DEVICE_CLIENT_ID,
    "cognito:groups": ["starkeep-users"],
  });
  return await handler(
    {
      rawPath: `/apps/${appId}/sync/exchange`,
      requestContext: { http: { method: "POST" } },
      headers: { ...SYNC_HEADERS, "X-Starkeep-User-Token": token },
      body: "{}",
    },
    context,
  );
}

describe("an app's signed requests", () => {
  it("decrypt the secret once while nobody changes it", async () => {
    store.put(credentialOf("steady"), { hmacSecret: "s1" });
    for (let i = 0; i < 4; i++) {
      expect(await signedStatus("steady", "s1")).toBe(200);
      pass(LIFETIME_MS);
    }
    expect(store.decryptions).toEqual([credentialOf("steady")]);
    expect(store.checks).toHaveLength(3);
  });

  it("read nothing within five minutes of the last look", async () => {
    store.put(credentialOf("recent"), { hmacSecret: "s1" });
    await signedStatus("recent", "s1");
    pass(LIFETIME_MS);
    await signedStatus("recent", "s1");
    store.forgetReads();
    pass(LIFETIME_MS - 1);
    expect(await signedStatus("recent", "s1")).toBe(200);
    expect([...store.decryptions, ...store.checks]).toEqual([]);
  });

  it("need the new secret five minutes after a change", async () => {
    store.put(credentialOf("changed"), { hmacSecret: "s1" });
    await signedStatus("changed", "s1");
    store.put(credentialOf("changed"), { hmacSecret: "s2" });
    pass(LIFETIME_MS);
    expect(await signedStatus("changed", "s1")).toBe(401);
    expect(await signedStatus("changed", "s2")).toBe(200);
    expect(store.decryptions).toHaveLength(2);
  });

  it("need the new secret after a reinstall, whose entry starts at version 1 again", async () => {
    store.put(credentialOf("again"), { hmacSecret: "s1" });
    await signedStatus("again", "s1");
    pass(LIFETIME_MS);
    store.delete(credentialOf("again"));
    store.put(credentialOf("again"), { hmacSecret: "s2" });
    expect(await signedStatus("again", "s1")).toBe(401);
    expect(await signedStatus("again", "s2")).toBe(200);
  });

  it("are refused five minutes after an uninstall, and work again right after a reinstall", async () => {
    store.put(credentialOf("removed"), { hmacSecret: "s1" });
    await signedStatus("removed", "s1");
    store.delete(credentialOf("removed"));
    pass(LIFETIME_MS);
    expect(await signedStatus("removed", "s1")).toBe(401);
    store.put(credentialOf("removed"), { hmacSecret: "s2" });
    expect(await signedStatus("removed", "s2")).toBe(200);
  });
});

describe("a refused signature", () => {
  it("is checked again with the new secret right after a reinstall", async () => {
    store.put(credentialOf("fresh"), { hmacSecret: "s1" });
    expect(await signedStatus("fresh", "s1")).toBe(200);
    pass(1000);
    store.delete(credentialOf("fresh"));
    store.put(credentialOf("fresh"), { hmacSecret: "s2" });
    expect(await signedStatus("fresh", "s2")).toBe(200);
    expect(await signedStatus("fresh", "s1")).toBe(401);
    expect(store.decryptions).toHaveLength(2);
  });

  it("decrypts nothing and asks once while the secret is the same", async () => {
    store.put(credentialOf("guessed"), { hmacSecret: "s1" });
    await signedStatus("guessed", "s1");
    store.forgetReads();
    for (let i = 0; i < 3; i++) expect(await signedStatus("guessed", "wrong")).toBe(401);
    expect(store.decryptions).toEqual([]);
    expect(store.checks).toHaveLength(3);
    expect(await signedStatus("guessed", "s1")).toBe(200);
  });

  it("ends the kept secret at once when the app is gone", async () => {
    store.put(credentialOf("left"), { hmacSecret: "s1" });
    await signedStatus("left", "s1");
    store.delete(credentialOf("left"));
    expect(await signedStatus("left", "wrong")).toBe(401);
    expect(await signedStatus("left", "s1")).toBe(401);
    expect((await computerExchange("left")).statusCode).toBe(401);
  });

  it("asks nothing when no secret could make the request valid", async () => {
    store.put(credentialOf("unsigned"), { hmacSecret: "s1" });
    await signedStatus("unsigned", "s1");
    store.forgetReads();
    const old = signRequest({
      appId: "unsigned",
      hmacSecret: "s1",
      method: "GET",
      path: "/health",
      timestamp: Date.now() - 10 * 60_000,
    });
    for (const headers of [{}, old]) {
      const event = {
        rawPath: "/apps/unsigned/health",
        requestContext: { http: { method: "GET" } },
        headers,
      };
      expect((await handler(event, context)).statusCode).toBe(401);
    }
    expect([...store.decryptions, ...store.checks]).toEqual([]);
  });

  it("stays refused when the store does not answer", async () => {
    store.put(credentialOf("throttled"), { hmacSecret: "s1" });
    await signedStatus("throttled", "s1");
    ssmMock.reset();
    ssmMock.onAnyCommand().rejects(new Error("Rate exceeded"));
    expect(await signedStatus("throttled", "wrong")).toBe(401);
  });
});

describe("a signed-in computer", () => {
  it("causes no decryption", async () => {
    store.put(credentialOf("notes"), { hmacSecret: "s1" });
    for (let i = 0; i < 3; i++) {
      // Past the gate: the database answers nothing here.
      expect((await computerExchange("notes")).statusCode).toBe(500);
      pass(LIFETIME_MS);
    }
    expect(store.decryptions).toEqual([]);
    expect(store.checks).toHaveLength(3);
  });

  it("is refused five minutes after an uninstall, and syncs right after a reinstall", async () => {
    store.put(credentialOf("gone"), { hmacSecret: "s1" });
    await computerExchange("gone");
    store.delete(credentialOf("gone"));
    pass(LIFETIME_MS);
    const refused = await computerExchange("gone");
    expect(refused.statusCode).toBe(401);
    expect(refused.body).toContain("Unknown app: gone");
    store.put(credentialOf("gone"), { hmacSecret: "s2" });
    expect((await computerExchange("gone")).statusCode).toBe(500);
  });

  it("syncs while the app's entry holds no secret, which refuses the app's own requests", async () => {
    store.put(credentialOf("damaged"), {});
    expect((await computerExchange("damaged")).statusCode).toBe(500);
    expect(await signedStatus("damaged", "s1")).toBe(401);
  });

  it("leaves the app's own signature check in place", async () => {
    store.put(credentialOf("both"), { hmacSecret: "s1" });
    await computerExchange("both");
    expect(await signedStatus("both", "s2")).toBe(401);
    expect(await signedStatus("both", "s1")).toBe(200);
    expect(store.decryptions).toEqual([credentialOf("both")]);
  });
});

describe("the links of a page with pictures", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const grants = {
    readableTypes: new Set<string>(),
    writableTypes: new Set<string>(),
    readableCategories: new Set(["image"]),
    writableCategories: new Set<string>(),
    writableMetadataCategories: new Set<string>(),
    allAccess: false,
  };
  const page = () =>
    Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const hash = i.toString(16).padStart(2, "0").padEnd(64, "0");
        const { libraryId } = testScope("photos", "u1");
        const subject = { appId: "photos", libraryId, commonData: true, reaches: "own" as const };
        const key = `common-data/u1/image/${hash.slice(0, 2)}/${hash}`;
        const link = await signFileUrl(subject, key, grants, 3600);
        if (!link.ok) throw new Error(link.message);
        return new URL(link.url).host;
      }),
    );

  it("share one decryption, and one look after five minutes", async () => {
    store.put(SIGNING_PARAM, { keyPairId: "K", domain: "one.example", privateKey });
    expect(new Set(await page())).toEqual(new Set(["one.example"]));
    expect(store.decryptions).toEqual([SIGNING_PARAM]);
    pass(LIFETIME_MS);
    await page();
    expect(store.decryptions).toHaveLength(1);
    expect(store.checks).toEqual([SIGNING_PARAM]);

    store.put(SIGNING_PARAM, { keyPairId: "K", domain: "two.example", privateKey });
    pass(LIFETIME_MS);
    expect(new Set(await page())).toEqual(new Set(["two.example"]));
    expect(store.decryptions).toHaveLength(2);
  });
});

describe("a read that fails", () => {
  const unanswered = () => {
    ssmMock.reset();
    ssmMock.onAnyCommand().rejects(new Error("Rate exceeded"));
  };

  it("neither admits nor calls the app unknown, and the next request asks again", async () => {
    store.put(credentialOf("busy"), { hmacSecret: "s1" });
    expect(await signedStatus("busy", "s1")).toBe(200);
    pass(LIFETIME_MS);
    unanswered();
    expect(await signedStatus("busy", "s1")).toBe(500);
    const exchange = await computerExchange("busy");
    expect(exchange.statusCode).toBe(500);
    expect(exchange.body).not.toContain("Unknown app");

    store.install(ssmMock);
    store.delete(credentialOf("busy"));
    expect(await signedStatus("busy", "s1")).toBe(401);
    expect((await computerExchange("busy")).statusCode).toBe(401);
  });

  it("fails each parallel caller once, and is not kept", async () => {
    const secrets = new StoredSecrets(() => new SSMClient({}), LIFETIME_MS);
    const read = () => secrets.read("shared", (raw) => raw ?? null);
    unanswered();
    const failed = await Promise.allSettled([read(), read()]);
    expect(failed.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(ssmMock.calls()).toHaveLength(1);

    store.install(ssmMock);
    store.put("shared", { hmacSecret: "s1" });
    expect(await read()).toBe(JSON.stringify({ hmacSecret: "s1" }));
  });
});

describe("parallel readers of two entries", () => {
  it("each get their own entry's secret", async () => {
    store.put("one", { hmacSecret: "s1" });
    store.put("two", { hmacSecret: "s2" });
    const secrets = new StoredSecrets(() => new SSMClient({}), LIFETIME_MS);
    const read = (name: string) => secrets.read(name, (raw) => JSON.parse(raw!).hmacSecret);
    expect(await Promise.all(["one", "two", "one"].map(read))).toEqual(["s1", "s2", "s1"]);
    expect(store.decryptions).toEqual(["one", "two"]);
  });
});

describe("with a lifetime of 0", () => {
  it("a change, an uninstall and a reinstall count at the next read, and nothing else decrypts", async () => {
    const secrets = new StoredSecrets(() => new SSMClient({}), 0);
    const read = () => secrets.read("app", (raw) => JSON.parse(raw!).hmacSecret);
    store.put("app", { hmacSecret: "s1" });
    expect([await read(), await read(), await secrets.exists("app")]).toEqual(["s1", "s1", true]);
    expect(store.decryptions).toHaveLength(1);

    store.put("app", { hmacSecret: "s2" });
    expect(await read()).toBe("s2");

    store.delete("app");
    expect(await secrets.exists("app")).toBe(false);
    await expect(read()).rejects.toThrow("not found");

    store.put("app", { hmacSecret: "s3" });
    expect([await secrets.exists("app"), await read()]).toEqual([true, "s3"]);
  });
});

describe("a read that an ended request left behind", () => {
  it("answers no later request", async () => {
    const answers: Array<(answer: object) => void> = [];
    const ssm = { send: () => new Promise((resolve) => answers.push(resolve)) };
    const secrets = new StoredSecrets(() => ssm as unknown as SSMClient, LIFETIME_MS);
    const read = () => secrets.read("name", (raw) => raw ?? null);
    const left = read();
    pass(LIFETIME_MS);
    const later = read();
    answers[0]!(secretAnswer({ WithDecryption: true }, "old"));
    expect(await left).toBe("old");
    answers[1]!(secretAnswer({ WithDecryption: true }, "new", 2));
    expect(await later).toBe("new");
    expect(await read()).toBe("new");
  });
});
