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
import { SIGN_IN_ADDRESS_TTL_MS } from "@starkeep/protocol-primitives";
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
    app: opens(await send(START, startQuery)),
    "sign-out": opens(await send("/auth/sign-out", signOutQuery)),
    device: JSON.parse((await send("/auth/config")).body).cognitoDomain,
    consent: opens(await send("/connections", { host: CONNECT })),
  };
}
const every = (host: string) => ({ app: host, "sign-out": host, device: host, consent: host });

describe("while auth.<domain> is live", () => {
  it("opens the sign-in page there from an app, a device and a consent page (ACCESS-856)", async () => {
    expect(await ways()).toEqual(every(AUTH));
  });

  it("still calls AWS's address itself, which needs no DNS record of the domain (ACCESS-859)", async () => {
    const start = await send("/connections", { host: CONNECT });
    const state = new URL(start.headers!.Location!).searchParams.get("state")!;
    const cookies = start.cookies!.filter((c) => !/Max-Age=0/.test(c)).map((c) => c.split(";")[0]!);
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
  const PATHS = ["/", "/oauth2", "/oauth2/", "/oauth2/authorize", "/login"];
  const NAMES = ["cognito", "csrf-state", "XSRF-TOKEN", "csrf-state-legacy", "page-data", "lang"];
  /** Every deletion for `scopes`, the most useful first. */
  const all = (...scopes: string[]) =>
    NAMES.flatMap((name) =>
      ["", "; Secure; Partitioned"].flatMap((kind) =>
        scopes.flatMap((scope) =>
          PATHS.map((path) => `${name}=; Domain=${scope}; Path=${path}; Max-Age=0${kind}`),
        ),
      ),
    );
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

  it("go in the one answer that opens the sign-in page, from each start", async () => {
    const starts = {
      app: await send(START, viewer(DOMAIN)),
      "own address": await send(START, own(`photos.${DOMAIN}`)),
      "sign-out": await send("/auth/sign-out", { ...viewer(DOMAIN), ...signOutQuery }),
      consent: await send("/connections", { host: CONNECT }),
    };
    for (const [name, res] of Object.entries(starts)) {
      expect(res.statusCode, name).toBe(302);
      expect(new URL(res.headers!.Location!).host, name).toBe(AUTH);
      expect(deletions(res), name).toEqual(pageCookieDeletions(AUTH, DOMAIN));
      // The cookie of the sign-in itself stays.
      expect(
        res.cookies!.some((c) => !/Max-Age=0/.test(c)),
        name,
      ).toBe(true);
    }
  });

  it("go with a refused start too", async () => {
    const res = await send(START, { ...viewer(DOMAIN), queryStringParameters: { app: "none" } });
    expect(res.statusCode).toBe(404);
    expect(deletions(res)).toEqual(pageCookieDeletions(AUTH, DOMAIN));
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

  it("reach every name, path, scope and kind on a domain of two parts", () => {
    for (const domain of ["example.com", `${"a".repeat(54)}.com`]) {
      expect(pageCookieDeletions(`auth.${domain}`, domain), domain).toEqual(all(domain));
    }
  });

  it("leave out the least useful ones when one answer cannot carry the list", () => {
    // 58 characters are the longest domain with a sign-in page of its own.
    const threeParts = `a.${"b".repeat(52)}.com`;
    const manyParts = `${"a.".repeat(27)}com`;
    for (const domain of [DOMAIN, "a.b.c.example-name.com", threeParts, manyParts]) {
      const labels = domain.split(".");
      const list = all(...labels.slice(0, -1).map((_, i) => labels.slice(i).join(".")));
      const sent = pageCookieDeletions(`auth.${domain}`, domain);
      expect(sent, domain).toEqual(list.slice(0, sent.length));
      const bytes = (deletions: string[]) =>
        deletions.map((c) => `set-cookie: ${c}\r\n`).join("").length;
      expect(bytes(sent), domain).toBeLessThanOrEqual(8_000);
      expect(bytes(list.slice(0, sent.length + 1)), domain).toBeGreaterThan(8_000);
    }
    const sent = pageCookieDeletions(`auth.${threeParts}`, threeParts);
    for (const name of NAMES.slice(0, 3)) {
      expect(
        sent.filter((c) => c.startsWith(`${name}=`)),
        name,
      ).toHaveLength(20);
    }
  });
});
