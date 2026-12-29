/**
 * The two addresses of the sign-in page (STA-300), through the function's own
 * handler: the one that AWS gave the user pool, and `auth.<domain>` on a cloud
 * with its own domain. Sign-ins of cloud apps have their cases for both
 * addresses in `handler-sign-in.test.ts`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, ParameterNotFound, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { SIGN_IN_ADDRESS_TTL_MS, signInCookieDeletions } from "@starkeep/protocol-primitives";
import { __resetConnectAddressForTests } from "../src/connect-address.js";
import {
  __resetSignInAddressForTests,
  pageCookieDeletions,
  signInHosts,
} from "../src/sign-in-address.js";
import type { APIGatewayEvent, APIGatewayResponse, LambdaContext } from "../src/handler-utils.js";
import { delegationSigningKeyFromPem } from "../src/delegation-tokens.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import { FakeDsql } from "./fake-dsql.js";
import { SIGN_IN_PARAMETER } from "./sign-in-page.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const DOMAIN = "cloud.example.com";
const GATEWAY = "abc123.execute-api.us-east-1.amazonaws.com";
const CONNECT = `connect.${DOMAIN}`;
const AUTH = `auth.${DOMAIN}`;
const COGNITO = "teststack.auth.us-east-1.amazoncognito.com";
const CONNECTORS = "test-connectors-client";
const CONNECT_PARAMETER = "/teststack/app-creds/_connect-address";
const SIGNING_PARAMETER = "/teststack/platform/cloudfront-signing";

const ssm = mockClient(SSMClient);
const sts = mockClient(STSClient);
const key = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

let mod: typeof import("../src/api-handler.js");
/** The addresses of AWS that the function called. */
let called: string[];

async function send(
  path: string,
  over: Partial<Omit<APIGatewayEvent, "requestContext">> & { method?: string; host?: string } = {},
): Promise<APIGatewayResponse> {
  const { method = "GET", host, ...event } = over;
  return (await mod.handler(
    {
      rawPath: path,
      requestContext: { http: { method }, ...(host ? { domainName: host } : {}) },
      headers: {},
      ...event,
    },
    context,
  )) as APIGatewayResponse;
}

/** A browser that follows the redirects of `path` and keeps the cookies. */
async function browse(
  path: string,
  event: Parameters<typeof send>[1] = {},
  keepsCookies = true,
  planted: readonly string[] = [],
): Promise<APIGatewayResponse[]> {
  const jar = new Map<string, string>();
  const answers: APIGatewayResponse[] = [];
  let next = { path, query: event.queryStringParameters };
  for (;;) {
    const cookies = [...planted, ...[...jar].map(([name, value]) => `${name}=${value}`)];
    const res = await send(next.path, { ...event, queryStringParameters: next.query, cookies });
    answers.push(res);
    expect(answers.length, "a loop").toBeLessThan(10);
    for (const c of keepsCookies ? (res.cookies ?? []) : []) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (!/; Domain=/.test(c)) jar.set(name!, value!);
    }
    const location = res.headers?.Location;
    if (!location?.startsWith("/")) return answers;
    const url = new URL(location, "https://any.example");
    next = { path: url.pathname, query: Object.fromEntries(url.searchParams) };
  }
}

const opens = (res: APIGatewayResponse) => new URL(res.headers!.Location!).host;

/** What Parameter Store answers for the sign-in page's address. */
function parameter(value: string | Error | null): void {
  const read = ssm.on(GetParameterCommand, { Name: SIGN_IN_PARAMETER });
  if (value === null) read.rejects(new ParameterNotFound({ message: "none", $metadata: {} }));
  else if (typeof value === "string") read.resolves({ Parameter: { Value: value } });
  else read.rejects(value);
}
const LIVE = JSON.stringify({ signInHost: AUTH });

const reads = () =>
  ssm.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === SIGN_IN_PARAMETER)
    .length;

/** A consent page as a signed-in person sees it. */
async function pageOn(host: string): Promise<APIGatewayResponse> {
  const token = await mintTestUserToken({
    aud: CONNECTORS,
    "cognito:groups": ["starkeep-users"],
  });
  const res = await send("/connections", { host, cookies: [`__Host-sk_connections=${token}`] });
  expect(res.statusCode).toBe(200);
  return res;
}
const formTargets = (res: APIGatewayResponse) =>
  /form-action ([^;]*);/.exec(res.headers!["Content-Security-Policy"]!)![1]!.split(" ");

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "aurora.invalid",
    S3_BUCKET: "fake-bucket",
    HMAC_CACHE_TTL_MS: "0",
    STARKEEP_COGNITO_DOMAIN: COGNITO,
    CONNECT_ADDRESS_PARAM: CONNECT_PARAMETER,
    CLOUDFRONT_SIGNING_PARAM: SIGNING_PARAMETER,
    STARKEEP_ORIGIN_SECRET: "o".repeat(40),
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_CONNECTORS_USER_POOL_CLIENT_ID = CONNECTORS;
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = "device";
  const fixture = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (!/\/oauth2\/(token|revoke)$/.test(url)) return fixture(input, init);
    called.push(new URL(url).host);
    if (url.endsWith("revoke")) return new Response("", { status: 200 });
    return Response.json({
      id_token: await mintTestUserToken({
        aud: CONNECTORS,
        "cognito:groups": ["starkeep-users"],
      }),
      refresh_token: "refresh-1",
    });
  });
  mod = await import("../src/api-handler.js");
});

beforeEach(() => {
  process.env.SIGN_IN_ADDRESS_PARAM = SIGN_IN_PARAMETER;
  sts.reset();
  sts.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  ssm.reset();
  ssm.on(GetParameterCommand).rejects(new ParameterNotFound({ message: "no", $metadata: {} }));
  ssm.on(GetParameterCommand, { Name: "/teststack/app-creds/photos" }).resolves({
    Parameter: { Value: JSON.stringify({ hmacSecret: "s" }) },
  });
  ssm.on(GetParameterCommand, { Name: SIGNING_PARAMETER }).resolves({
    Parameter: { Value: JSON.stringify({ keyPairId: "K", domain: DOMAIN, privateKey: "P" }) },
  });
  ssm.on(GetParameterCommand, { Name: CONNECT_PARAMETER }).resolves({
    Parameter: {
      Value: JSON.stringify({ gatewayHost: GATEWAY, connectHost: CONNECT, forwards: true }),
    },
  });
  parameter(LIVE);
  __resetConnectAddressForTests();
  __resetSignInAddressForTests();
  called = [];
  mod.__setDelegationSigningKeyForTests(key);
  mod.__setDatabaseClientFactoryForTests(
    new FakeDsql()
      .on(/from "platform"\."app_registry"/, [])
      .on(/^select .* from "delegation"/, [])
      .on(/^select "a"\."user_id"/, []),
  );
});

afterEach(() => vi.useRealTimers());

const START = "/auth/start";
const startQuery = { queryStringParameters: { app: "photos", return: "/apps/photos/" } };
const signOutQuery = { queryStringParameters: { app: "photos" } };

/** Where each way into the sign-in page leads. */
async function ways(): Promise<Record<string, string>> {
  return {
    app: opens((await browse(START, startQuery)).at(-1)!),
    "sign-out": opens((await browse("/auth/sign-out", signOutQuery)).at(-1)!),
    device: JSON.parse((await send("/auth/config")).body).cognitoDomain,
    consent: opens((await browse("/connections", { host: CONNECT })).at(-1)!),
  };
}
const every = (host: string) => ({ app: host, "sign-out": host, device: host, consent: host });

describe("while auth.<domain> is live", () => {
  it("opens the sign-in page there from an app, a device and a consent page (ACCESS-856)", async () => {
    expect(await ways()).toEqual(every(AUTH));
  });

  it("still calls AWS's address itself, which needs no DNS record of the domain (ACCESS-859)", async () => {
    const answers = await browse("/connections", { host: CONNECT });
    const state = new URL(answers.at(-1)!.headers!.Location!).searchParams.get("state")!;
    const pending = answers.flatMap((r) => r.cookies!).filter((c) => !/Max-Age=0/.test(c));
    const cookies = [pending.at(-1)!.split(";")[0]!];
    const back = await send("/connect/callback", {
      host: CONNECT,
      cookies,
      queryStringParameters: { state, code: "c1" },
    });
    expect(back.statusCode).toBeLessThan(400);
    expect(new Set(called)).toEqual(new Set([COGNITO]));
  });

  it("returns to AWS's address once the parameter is gone (ACCESS-856)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await send(START, startQuery);
    parameter(null);
    vi.setSystemTime(Date.now() + SIGN_IN_ADDRESS_TTL_MS);
    expect(await ways()).toEqual(every(COGNITO));
  });
});

describe("the parameter", () => {
  it("is read once a minute, its absence too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const value of [LIVE, null]) {
      parameter(value);
      __resetSignInAddressForTests();
      const before = reads();
      await send("/auth/config");
      vi.setSystemTime(Date.now() + SIGN_IN_ADDRESS_TTL_MS - 1);
      await send("/auth/config");
      expect(reads() - before).toBe(1);
      vi.setSystemTime(Date.now() + 1);
      await send("/auth/config");
      expect(reads() - before).toBe(2);
    }
  });

  it("that cannot be read leaves sign-ins on AWS's address, and the next one asks again", async () => {
    parameter(new Error("throttled"));
    expect(await ways()).toEqual(every(COGNITO));
    parameter(LIVE);
    expect(await ways()).toEqual(every(AUTH));
  });

  it.each(["", "not json", "null", "{}", '{"signInHost":"evil.example"}'])(
    "that names no address of the sign-in page leaves sign-ins on AWS's address: %s",
    async (value) => {
      parameter(value);
      expect(await ways()).toEqual(every(COGNITO));
    },
  );

  it("is not read on a cloud without its own domain", async () => {
    delete process.env.SIGN_IN_ADDRESS_PARAM;
    expect(await ways()).toEqual(every(COGNITO));
    expect(formTargets(await pageOn(CONNECT))).toEqual(["'self'", `https://${COGNITO}`]);
    expect(reads()).toBe(0);
  });
});

describe("the forms of a consent page", () => {
  // The next copy of the function may know another address of the sign-in page.
  it.each([
    ["live", LIVE],
    ["not live", null],
    ["unreadable", new Error("throttled")],
  ])("may lead to both addresses while auth.<domain> is %s", async (_state, value) => {
    parameter(value);
    const both = ["'self'", `https://${COGNITO}`, `https://${AUTH}`];
    expect(formTargets(await pageOn(CONNECT))).toEqual(both);
    ssm
      .on(GetParameterCommand, { Name: CONNECT_PARAMETER })
      .rejects(new ParameterNotFound({ message: "none", $metadata: {} }));
    __resetConnectAddressForTests();
    expect(formTargets(await pageOn(GATEWAY))).toEqual(both);
  });

  it("name only addresses of this cloud", () => {
    const named = (host: string, publicHost: string | null, live: string | null = null) =>
      signInHosts({ awsHost: COGNITO, live, host, publicHost });
    expect(named(GATEWAY, "d1.cloudfront.net")).toEqual([COGNITO]);
    expect(named(GATEWAY, null)).toEqual([COGNITO]);
    expect(named(GATEWAY, null, AUTH)).toEqual([COGNITO, AUTH]);
    // The page's own host decides, because a change of the domain is under way.
    expect(named(CONNECT, "second.example.com")).toEqual([COGNITO, AUTH]);
  });
});

describe("cookies of other pages for the sign-in page (ACCESS-860)", () => {
  const viewer = (host: string) => ({
    ...startQuery,
    headers: { "x-starkeep-origin": "o".repeat(40), "x-starkeep-viewer-host": host },
  });
  const deletions = (res: APIGatewayResponse) =>
    (res.cookies ?? []).filter((c) => /; Domain=/.test(c));
  const own = (host: string) => ({
    ...viewer(host),
    headers: { ...viewer(host).headers, "x-starkeep-host-mode": "own" },
  });

  /** The ways into the sign-in page that a browser can go. */
  const entries = (domain: string): Record<string, [string, Parameters<typeof send>[1]]> => ({
    app: [START, viewer(domain)],
    "own address": [START, own(`photos.${domain}`)],
    "sign-out": ["/auth/sign-out", { ...viewer(domain), ...signOutQuery }],
    consent: ["/connections", { host: `connect.${domain}` }],
  });
  let clock = Date.now();
  /** Give the cloud another domain. */
  function domainIs(domain: string): void {
    // The function kept the last domain for some minutes.
    vi.useFakeTimers({ toFake: ["Date"], now: (clock += 3_600_000) });
    parameter(JSON.stringify({ signInHost: `auth.${domain}` }));
    ssm.on(GetParameterCommand, { Name: SIGNING_PARAMETER }).resolves({
      Parameter: { Value: JSON.stringify({ keyPairId: "K", domain, privateKey: "P" }) },
    });
    ssm.on(GetParameterCommand, { Name: CONNECT_PARAMETER }).resolves({
      Parameter: {
        Value: JSON.stringify({
          gatewayHost: GATEWAY,
          connectHost: `connect.${domain}`,
          forwards: true,
        }),
      },
    });
  }

  it("go through redirects that keep the sign-in's own values", async () => {
    const back = "/apps/photos/album?of=1&and=2";
    const query = { app: "photos", return: back, drain: "1" };
    const event = { ...viewer(DOMAIN), queryStringParameters: query };
    const answers = await browse(START, event);
    expect(answers).toHaveLength(3);
    for (const [i, res] of answers.slice(0, -1).entries()) {
      const location = new URL(res.headers!.Location!, "https://any.example");
      expect(Object.fromEntries(location.searchParams)).toEqual({ ...query, cleared: `${i + 1}` });
    }
    const pending = answers.at(-1)!.cookies!.find((c) => c.startsWith("sk_sign_in="))!;
    const sealed = decodeURIComponent(/=([^;]*)/.exec(pending)![1]!);
    expect(JSON.parse(Buffer.from(sealed, "base64url").toString())).toMatchObject({
      app: "photos",
      return: back,
      state: new URL(answers.at(-1)!.headers!.Location!).searchParams.get("state"),
    });
  });

  it("are not skipped by a made-up count, and a browser without cookies meets no loop", async () => {
    for (const [name, [path, event]] of Object.entries(entries(DOMAIN))) {
      const without = await browse(path, event, false);
      expect(
        without.map((r) => r.statusCode),
        name,
      ).toEqual([302, 400]);
      if (name === "consent") continue;
      for (const cleared of ["1", "2", "3", "-1", "0.5", "x", ""]) {
        const queryStringParameters = { ...event!.queryStringParameters, cleared };
        const [res] = await browse(path, { ...event, queryStringParameters });
        const first = deletions(res!).length > 0;
        expect([302, 400], `${name} ${cleared}`).toContain(res!.statusCode);
        if (first) expect(deletions(res!)).toEqual(signInCookieDeletions(DOMAIN)[0]);
        else expect(res!.statusCode).toBe(400);
      }
    }
    const [begun] = await browse("/connections", { host: CONNECT }, false);
    const state = new URL(begun!.headers!.Location!, "https://any.example").searchParams.get(
      "state",
    )!;
    const cookies = begun!
      .cookies!.filter((c) => !/Max-Age=0/.test(c))
      .map((c) => c.split(";")[0]!);
    const skipped = await send("/connect/callback", {
      host: CONNECT,
      cookies,
      queryStringParameters: { state, cleared: "2" },
    });
    expect(skipped.statusCode).toBe(400);
  });

  it("go beside a copy of the proving cookie that another app's page set", async () => {
    // A page of the host can set a partitioned copy, which the browser sends too.
    const planted = [1, 2].map((answers) => `__Host-sk_cleared_${answers}=0`);
    for (const [name, [path, event]] of Object.entries(entries(DOMAIN))) {
      const answers = await browse(path, event, true, planted);
      expect(answers.map(deletions), name).toEqual(signInCookieDeletions(DOMAIN));
      expect(opens(answers.at(-1)!), name).toBe(`auth.${DOMAIN}`);
    }
  });

  it("leave the newer of two consent pages that open at once", async () => {
    const open = async (cookies: string[], location?: string) => {
      const url = new URL(location ?? "/connections", "https://any.example");
      const res = await send(url.pathname, {
        host: CONNECT,
        cookies,
        queryStringParameters: Object.fromEntries(url.searchParams),
      });
      const pending = res.cookies!.find((c) => c.startsWith("__Host-sk_connect="));
      return { res, cookies: pending ? [pending.split(";")[0]!] : cookies };
    };
    const older = await open([]);
    const newer = await open(older.cookies);
    const refused = await open(newer.cookies, older.res.headers!.Location);
    expect(refused.res.statusCode).toBe(400);
    let next = await open(refused.cookies, newer.res.headers!.Location);
    while (next.res.headers?.Location?.startsWith("/")) {
      next = await open(next.cookies, next.res.headers.Location);
    }
    expect(next.res.statusCode).toBe(302);
    expect(opens(next.res)).toBe(`auth.${DOMAIN}`);
  });

  it("go with a refused start too, so the next try starts clean", async () => {
    const answers = await browse(START, {
      ...viewer(DOMAIN),
      queryStringParameters: { app: "none" },
    });
    expect(answers.at(-1)!.statusCode).toBe(404);
    expect(answers.map(deletions)).toEqual(signInCookieDeletions(DOMAIN));
  });

  it("stay while sign-ins open AWS's address, which has no such neighbour", async () => {
    parameter(null);
    expect(deletions(await send(START, viewer(DOMAIN)))).toEqual([]);
    expect(deletions(await send("/connections", { host: CONNECT }))).toEqual([]);
  });

  it("stay on a host that no browser lets delete them", () => {
    for (const host of [GATEWAY, "d1.cloudfront.net", "example.com", `x${DOMAIN}`]) {
      expect(pageCookieDeletions(AUTH, host), host).toEqual([]);
    }
    expect(pageCookieDeletions(COGNITO, DOMAIN)).toEqual([]);
    expect(pageCookieDeletions(null, DOMAIN)).toEqual([]);
  });

  // Last, because the function keeps the last domain for some minutes.
  // Its last domain has the most parts that a sign-in address allows.
  it.each(["example.com", DOMAIN, "cloud.home.example.com", "a.b.c.example-name.com"])(
    "all go before the sign-in page opens, on %s",
    async (domain) => {
      domainIs(domain);
      const expected = signInCookieDeletions(domain);
      for (const [name, [path, event]] of Object.entries(entries(domain))) {
        const answers = await browse(path, event);
        expect(answers.map(deletions), name).toEqual(expected);
        const last = answers.at(-1)!;
        expect(opens(last), name).toBe(`auth.${domain}`);
      }
    },
  );
});
