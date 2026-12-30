/**
 * The consent and connections pages on their two hosts, through the function's
 * own handler: the gateway's execute-api host name, and `connect.<domain>` on
 * a cloud with its own domain.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, ParameterNotFound, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import {
  CONNECT_ADDRESS_SWITCH_WAIT_MS,
  CONNECT_ADDRESS_TTL_MS,
  CONSENT_ROUTES,
  parseConnectAddress,
} from "@starkeep/protocol-primitives";
import { __resetConnectAddressForTests } from "../src/connect-address.js";
import type { APIGatewayEvent, APIGatewayResponse, LambdaContext } from "../src/handler-utils.js";
import { delegationSigningKeyFromPem } from "../src/delegation-tokens.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const GATEWAY = "abc123.execute-api.us-east-1.amazonaws.com";
const CONNECT = "connect.cloud.example.com";
const COGNITO = "teststack.auth.us-east-1.amazoncognito.com";
const CONNECTORS = "test-connectors-client";
const PARAMETER = "/teststack/app-creds/_connect-address";
const LIVE = { gatewayHost: GATEWAY, connectHost: CONNECT, forwards: true };
const REDIRECT = "http://127.0.0.1:53124/callback";
const DOMAIN = "cloud.example.com";
const CLOUDFRONT = "d111.cloudfront.net";
const SIGNING_PARAMETER = "/teststack/cloudfront-signing";
const AS_METADATA = "/.well-known/oauth-authorization-server";

// The document of a program lies on the program's own website.
vi.mock("../src/oauth-clients.js", async (original) => ({
  ...(await original<typeof import("../src/oauth-clients.js")>()),
  loadClient: async (clientId: string) => ({
    ok: true,
    client: { clientId, clientName: "Example", redirectUris: ["http://127.0.0.1/callback"] },
  }),
}));

const ssm = mockClient(SSMClient);
const sts = mockClient(STSClient);
const key = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

let mod: typeof import("../src/api-handler.js");
let db: FakeDsql;
let cognito: { url: string; body: URLSearchParams }[];

const FORWARDED = ["/connect", "/connect/job", "/connect/authorize", "/connections"];
const pathOf = (route: { path: string }) => route.path.replace("{id}", "abc");
const FORMS = CONSENT_ROUTES.filter((r) => r.browserPage && r.method === "POST");

async function send(
  host: string | undefined,
  path: string,
  over: Partial<Omit<APIGatewayEvent, "requestContext">> & { method?: string } = {},
): Promise<APIGatewayResponse> {
  const { method = "GET", ...event } = over;
  return (await mod.handler(
    {
      rawPath: path,
      requestContext: { http: { method }, ...(host === undefined ? {} : { domainName: host }) },
      headers: {},
      ...event,
      ...(event.rawQueryString
        ? { queryStringParameters: Object.fromEntries(new URLSearchParams(event.rawQueryString)) }
        : {}),
    },
    context,
  )) as APIGatewayResponse;
}

/** What the parameter holds, or null when the cloud has none. */
function parameter(value: unknown): void {
  const read = ssm.on(GetParameterCommand, { Name: PARAMETER });
  if (value === null) {
    read.rejects(new ParameterNotFound({ message: "not found", $metadata: {} }));
  } else {
    read.resolves({
      Parameter: { Value: typeof value === "string" ? value : JSON.stringify(value) },
    });
  }
  __resetConnectAddressForTests();
}

const reads = () =>
  ssm.commandCalls(GetParameterCommand).filter((c) => c.args[0].input.Name === PARAMETER).length;

/** What an app on `viewer` says about its sign-in, read through CloudFront as a program does. */
const describedOn = (viewer: string) =>
  send(GATEWAY, "/.well-known/oauth-protected-resource/apps/probe/mcp", {
    headers: { "x-starkeep-origin": "anything", "x-starkeep-viewer-host": viewer },
  });
const serversOn = async (viewer: string) =>
  (JSON.parse((await describedOn(viewer)).body) as { authorization_servers: string[] })
    .authorization_servers;

const cookiesOf = (res: APIGatewayResponse) =>
  (res.cookies ?? []).filter((c) => !/Max-Age=0/.test(c)).map((c) => c.split(";", 1)[0]!);
/** The host that opens a page, where its sign-in ends, or the host that a forward names. */
const opensOn = (res: APIGatewayResponse) => {
  const to = new URL(res.headers!.Location!);
  return to.host === COGNITO ? new URL(to.searchParams.get("redirect_uri")!).host : to.host;
};

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "aurora.invalid",
    S3_BUCKET: "fake-bucket",
    STARKEEP_COGNITO_DOMAIN: COGNITO,
    CONNECT_ADDRESS_PARAM: PARAMETER,
    CLOUDFRONT_SIGNING_PARAM: SIGNING_PARAMETER,
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_CONNECTORS_USER_POOL_CLIENT_ID = CONNECTORS;
  const fixture = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(`https://${COGNITO}/`)) return fixture(input, init);
    cognito.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
    if (!url.endsWith("/oauth2/token")) return new Response("", { status: 200 });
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
  ssm.on(GetParameterCommand, { Name: SIGNING_PARAMETER }).resolves({
    Parameter: {
      Value: JSON.stringify({
        keyPairId: "K1",
        domain: DOMAIN,
        hosts: [DOMAIN, CLOUDFRONT],
        privateKey: "x",
      }),
    },
  });
  parameter(LIVE);
  cognito = [];
  mod.__setDelegationSigningKeyForTests(key);
  db = new FakeDsql();
  db.otherwise(/from "platform"\."app_registry"/, [
    {
      app_id: "probe",
      name: "Probe",
      manifest: JSON.stringify({
        infraRequirements: {
          compute: { handlers: [{ routes: [{ route: "POST /mcp", auth: "delegated" }] }] },
        },
      }),
    },
  ]);
  mod.__setDatabaseClientFactoryForTests(db);
});

afterEach(() => vi.useRealTimers());

describe("a cloud without its own domain", () => {
  it("serves every consent route on the gateway's own address and forwards none (ACCESS-842)", async () => {
    parameter(null);
    for (const route of CONSENT_ROUTES) {
      const res = await send(GATEWAY, pathOf(route), { method: route.method });
      expect(res.statusCode, route.name).not.toBe(404);
      expect(res.headers?.Location ?? "", route.name).not.toContain("connect.");
    }
    for (const path of ["/connect", "/connections"]) {
      const asked = new URL((await send(GATEWAY, path)).headers!.Location!);
      expect(asked.host).toBe(COGNITO);
      expect(asked.searchParams.get("redirect_uri")).toBe(`https://${GATEWAY}/connect/callback`);
    }
  });

  it("keeps serving the pages on a cloud whose function knows no parameter", async () => {
    delete process.env.CONNECT_ADDRESS_PARAM;
    try {
      expect(opensOn(await send(GATEWAY, "/connect"))).toBe(GATEWAY);
      expect(reads()).toBe(0);
    } finally {
      process.env.CONNECT_ADDRESS_PARAM = PARAMETER;
    }
  });
});

describe("a link on the gateway's own address", () => {
  it("leads a page that a person opens to connect.<domain>, with the query unchanged (ACCESS-868)", async () => {
    const query = "app=probe&client=Claude%20Code+x&state=a%2Fb%3D%3D&state=2&%C3%A9=%zz&empty=";
    for (const path of FORWARDED) {
      const res = await send(GATEWAY, path, {
        rawQueryString: query,
        cookies: ["__Host-sk_connect_csrf=" + "c".repeat(32)],
      });
      expect(res.statusCode, path).toBe(302);
      // The approval of a program says where it began, because `iss` rests on it.
      const mark = path === "/connect/authorize" ? "&starkeep_issuer=gateway" : "";
      expect(res.headers, path).toEqual({
        Location: `https://${CONNECT}${path}?${query}${mark}`,
        "Cache-Control": "no-store",
      });
      expect(res.cookies ?? [], path).toEqual([]);
    }
    expect((await send(GATEWAY, "/connections")).headers!.Location).toBe(
      `https://${CONNECT}/connections`,
    );
  });

  it("never leads to a host that the request names", async () => {
    for (const query of ["/evil.example", "@evil.example", "host=evil.example", "#x", "//evil"]) {
      const res = await send(GATEWAY, "/connect", {
        rawQueryString: query,
        headers: { host: "evil.example", "x-forwarded-host": "evil.example" },
      });
      expect(new URL(res.headers!.Location!).origin, query).toBe(`https://${CONNECT}`);
    }
  });

  it("forwards no form, no return from a sign-in and nothing that a program reads (ACCESS-866)", async () => {
    const stay = CONSENT_ROUTES.filter((r) => !FORWARDED.includes(r.path));
    expect(stay).toHaveLength(CONSENT_ROUTES.length - FORWARDED.length);
    for (const route of stay) {
      const res = await send(GATEWAY, pathOf(route), { method: route.method });
      expect(res.statusCode, route.name).not.toBe(302);
      expect(res.statusCode, route.name).not.toBe(404);
    }
    const metadata = await send(GATEWAY, AS_METADATA);
    expect(metadata.statusCode).toBe(200);
    expect(JSON.parse(metadata.body)).toMatchObject({
      issuer: `https://${GATEWAY}`,
      authorization_endpoint: `https://${GATEWAY}/connect/authorize`,
      token_endpoint: `https://${GATEWAY}/connect/token`,
    });
  });

  it("opens the page itself while the parameter is unreadable, malformed or another gateway's", async () => {
    for (const value of [
      "not json",
      "null",
      { ...LIVE, connectHost: "evil.example" },
      { ...LIVE, connectHost: "connect.example.com/evil" },
      { ...LIVE, forwards: undefined },
      { ...LIVE, gatewayHost: "cloud.example.com" },
      { ...LIVE, gatewayHost: "other.execute-api.us-east-1.amazonaws.com" },
    ]) {
      parameter(value);
      expect(opensOn(await send(GATEWAY, "/connect")), JSON.stringify(value)).toBe(GATEWAY);
    }
    ssm.on(GetParameterCommand, { Name: PARAMETER }).rejects(new Error("throttled"));
    __resetConnectAddressForTests();
    expect(opensOn(await send(GATEWAY, "/connect"))).toBe(GATEWAY);
  });

  it("follows a changed parameter after a minute at the latest", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(opensOn(await send(GATEWAY, "/connect"))).toBe(CONNECT);
    ssm
      .on(GetParameterCommand, { Name: PARAMETER })
      .rejects(new ParameterNotFound({ message: "gone", $metadata: {} }));
    vi.advanceTimersByTime(CONNECT_ADDRESS_TTL_MS - 1);
    expect(opensOn(await send(GATEWAY, "/connect"))).toBe(CONNECT);
    expect(reads()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(opensOn(await send(GATEWAY, "/connect"))).toBe(GATEWAY);
    // The absence is kept as well, so a cloud without a domain pays one read a minute.
    await send(GATEWAY, "/connect");
    expect(reads()).toBe(2);
  });
});

describe("connect.<domain>", () => {
  it("answers the pages and what a program reads there, and nothing else (ACCESS-134)", async () => {
    for (const route of CONSENT_ROUTES) {
      const res = await send(CONNECT, pathOf(route), { method: route.method });
      expect(res.statusCode, route.name).not.toBe(404);
    }
    expect((await send(CONNECT, AS_METADATA)).statusCode).toBe(200);
    expect(opensOn(await send(CONNECT, "/connect"))).toBe(CONNECT);
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/health"],
      ["OPTIONS", "/connect"],
      ["OPTIONS", "/apps/probe/"],
      ["GET", "/auth/config"],
      ["GET", "/auth/start"],
      ["POST", AS_METADATA],
      ["GET", "/.well-known/oauth-protected-resource/apps/probe/mcp"],
      ["GET", "/apps/probe/"],
      ["GET", "/apps/probe/health"],
      ["GET", "/apps/probe/data/types"],
      ["POST", "/apps/probe/sync/exchange"],
      ["GET", "/connect/"],
      ["GET", "/connect/other"],
    ] as const) {
      const res = await send(CONNECT, path, { method });
      expect(res.statusCode, `${method} ${path}`).toBe(404);
    }
  });

  it("refuses every consent path on a request that came through CloudFront, on any host (ACCESS-864)", async () => {
    const hosts = [GATEWAY, CONNECT, "cloud.example.com", "dice.cloud.example.com"];
    for (const host of hosts) {
      for (const header of ["x-starkeep-origin", "X-STARKEEP-ORIGIN"]) {
        for (const route of CONSENT_ROUTES) {
          const res = await send(host, pathOf(route), {
            method: route.method,
            headers: { [header]: "anything" },
          });
          expect(res.statusCode, `${host} ${route.name}`).toBe(404);
        }
      }
    }
  });

  it("answers the keys but no page before the parameter names the host", async () => {
    for (const value of [null, { ...LIVE, connectHost: "connect.other.example" }, "broken"]) {
      parameter(value);
      expect((await send(CONNECT, "/connect/jwks.json")).statusCode).toBe(200);
      for (const route of CONSENT_ROUTES.filter((r) => r.browserPage)) {
        const res = await send(CONNECT, pathOf(route), { method: route.method });
        expect(res.statusCode, route.name).toBe(404);
      }
    }
  });

  it("still answers after the gateway stopped forwarding, until the parameter goes (CLOUD-SETUP-869)", async () => {
    parameter({ ...LIVE, forwards: false });
    expect(opensOn(await send(GATEWAY, "/connect"))).toBe(GATEWAY);
    expect(opensOn(await send(CONNECT, "/connect"))).toBe(CONNECT);
  });

  it("answers no page on another name under the domain", async () => {
    for (const host of ["cloud.example.com", "dice.cloud.example.com", `${CONNECT}.evil.example`]) {
      expect((await send(host, "/connect")).statusCode, host).toBe(404);
    }
  });

  it("asks a person to try again while the parameter cannot be read", async () => {
    ssm.on(GetParameterCommand, { Name: PARAMETER }).rejects(new Error("throttled"));
    __resetConnectAddressForTests();
    const res = await send(CONNECT, "/connections");
    expect(res.statusCode).toBe(503);
    expect(res.headers!["Content-Type"]).toContain("text/html");
    expect(res.body).toContain("Try again");
  });

  it("starts and ends a sign-in there, beside planted cookies (ACCESS-865)", async () => {
    const planted = ["sk_connect=x", "sk_connect_csrf=" + "p".repeat(32), "sk_connections=x"];
    const start = await send(CONNECT, "/connections", { cookies: planted });
    const asked = new URL(start.headers!.Location!);
    expect(asked.searchParams.get("redirect_uri")).toBe(`https://${CONNECT}/connect/callback`);
    const back = await send(CONNECT, "/connect/callback", {
      rawQueryString: `code=c1&state=${asked.searchParams.get("state")}`,
      cookies: [...planted, ...cookiesOf(start)],
    });
    expect(back.statusCode).toBe(302);
    expect(back.headers!.Location).toBe("/connections");
    // AWS compares this address with the one the sign-in began with.
    expect(cognito[0]!.body.get("redirect_uri")).toBe(`https://${CONNECT}/connect/callback`);
    db.on(/from "delegation"\."grants"/, []).on(/from "delegation"\."jobs"/, []);
    const list = await send(CONNECT, "/connections", { cookies: [...planted, ...cookiesOf(back)] });
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain("No outside program has access to your data.");
  });

  it("refuses each form that does not come from its own page, on both hosts, with a valid form token (ACCESS-865)", async () => {
    expect(FORMS).toHaveLength(6);
    const csrf = "c".repeat(32);
    for (const [host, other] of [
      [CONNECT, GATEWAY],
      [GATEWAY, CONNECT],
    ] as const) {
      for (const route of FORMS) {
        for (const headers of [
          { "sec-fetch-site": "same-site", origin: "https://dice.cloud.example.com" },
          { "sec-fetch-site": "same-site", origin: `https://${host}` },
          { origin: "https://dice.cloud.example.com" },
          { origin: `https://${other}` },
          { origin: "null" },
          {},
        ] as Record<string, string>[]) {
          const res = await send(host, pathOf(route), {
            method: "POST",
            headers,
            cookies: [`__Host-sk_connect_csrf=${csrf}`],
            body: new URLSearchParams({ csrf }).toString(),
          });
          const label = `${host} ${route.name} ${JSON.stringify(headers)}`;
          expect(res.statusCode, label).toBe(403);
          expect(res.body, label).toContain("did not come from");
        }
      }
    }
    expect(db.calls(/insert|update|delete/)).toEqual([]);
    expect(cognito).toEqual([]);
  });

  it("answers a program with the issuer whose description the program read (ACCESS-866, ACCESS-867)", async () => {
    const query = new URLSearchParams({
      client_id: "https://client.example/metadata.json",
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
      resource: `https://${DOMAIN}/apps/probe/mcp`,
      scope: "read",
      state: "s1",
    });
    for (const described of [GATEWAY, CONNECT]) {
      const { issuer, authorization_endpoint } = JSON.parse(
        (await send(described, AS_METADATA)).body,
      ) as Record<string, string>;
      expect(issuer).toBe(`https://${described}`);
      for (const decision of ["approve", "deny"]) {
        // The request row that the callback stores, as the approval reads it back.
        db.on(ACCOUNT_APPS, onlyApps("probe"));
        db.on(/(select|insert|update|delete) .*"delegation"\."authorizations"/, [
          {
            id: "request-1",
            user_id: "test-user",
            client_id: query.get("client_id"),
            redirect_uri: REDIRECT,
            state: "s1",
            app_id: "probe",
            cognito_refresh_ciphertext: "x",
            expires_at_ms: Date.now() + 60_000,
            code_hash: null,
          },
        ]);
        // The program's link, and the forward that the gateway may answer with.
        let at = new URL(`${authorization_endpoint}?${query}`);
        let start = await send(at.host, at.pathname, { rawQueryString: at.search.slice(1) });
        if (described === GATEWAY) {
          at = new URL(start.headers!.Location!);
          start = await send(at.host, at.pathname, { rawQueryString: at.search.slice(1) });
        }
        expect(at.host).toBe(CONNECT);
        const state = new URL(start.headers!.Location!).searchParams.get("state");
        const page = await send(CONNECT, "/connect/callback", {
          rawQueryString: `code=c1&state=${state}`,
          cookies: cookiesOf(start),
        });
        const label = `${decision}, described by ${described}`;
        expect(page.statusCode, label).toBe(200);
        const hidden = [...page.body.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)];
        const form = Object.fromEntries(hidden.map((m) => [m[1]!, m[2]!]));
        const res = await send(CONNECT, "/connect/authorize/approve", {
          method: "POST",
          headers: { "sec-fetch-site": "same-origin" },
          cookies: [`__Host-sk_connect_csrf=${form.csrf}`, "__Host-sk_oauth_authz=request-1"],
          body: new URLSearchParams({
            ...form,
            authorization: "request-1",
            decision,
            mode: "read",
            days: "90",
          }).toString(),
        });
        expect(res.statusCode, label).toBe(303);
        const answer = new URL(res.headers!.Location!);
        expect(answer.origin, label).toBe(new URL(REDIRECT).origin);
        expect(answer.searchParams.has(decision === "approve" ? "code" : "error"), label).toBe(
          true,
        );
        expect(answer.searchParams.get("iss"), label).toBe(issuer);
      }
    }
  });

  // The gateway joins the values of a repeated name with a comma.
  it("counts only the gateway's own mark, and names itself for any other (ACCESS-867)", async () => {
    for (const [mark, issuer] of [
      ["gateway", GATEWAY],
      ["", CONNECT],
      ["https://evil.example", CONNECT],
      ["gateway,gateway", CONNECT],
      ["other,gateway", CONNECT],
    ] as const) {
      const query = new URLSearchParams({
        client_id: "https://client.example/metadata.json",
        redirect_uri: REDIRECT,
        response_type: "token",
        starkeep_issuer: mark,
      });
      const res = await send(CONNECT, "/connect/authorize", { rawQueryString: `${query}` });
      const answer = new URL(res.headers!.Location!);
      expect(answer.origin, mark).toBe(new URL(REDIRECT).origin);
      expect(answer.searchParams.get("error"), mark).toBe("unsupported_response_type");
      expect(answer.searchParams.get("iss"), mark).toBe(`https://${issuer}`);
    }
  });

  // The main gateway adds this header itself. The gateway of connect.<domain> adds none.
  it("lets a program in a web page read the answer of the token address (ACCESS-867)", async () => {
    const res = await send(CONNECT, "/connect/token", {
      method: "POST",
      headers: { origin: "https://program.example" },
      body: "grant_type=refresh_token",
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers!["Access-Control-Allow-Origin"]).toBe("*");
  });
});

describe("the sign-in that an app describes to a program", () => {
  it("names connect.<domain> alone on the domain, and no address of AWS (ACCESS-867)", async () => {
    const res = await describedOn(DOMAIN);
    expect(JSON.parse(res.body).authorization_servers).toEqual([`https://${CONNECT}`]);
    const server = await send(CONNECT, AS_METADATA);
    expect(JSON.parse(server.body)).toMatchObject({
      issuer: `https://${CONNECT}`,
      authorization_endpoint: `https://${CONNECT}/connect/authorize`,
      token_endpoint: `https://${CONNECT}/connect/token`,
    });
    expect(res.body + server.body).not.toContain("amazonaws.com");
  });

  it("names the gateway on the cloudfront.net address through every switch (ACCESS-866)", async () => {
    for (const value of [null, { ...LIVE, forwards: false }, LIVE]) {
      parameter(value);
      expect(await serversOn(CLOUDFRONT)).toEqual([`https://${GATEWAY}`]);
    }
  });

  it("names the gateway on the domain until connect.<domain> serves this domain (CLOUD-SETUP-862)", async () => {
    for (const value of [
      null,
      { ...LIVE, forwards: false },
      { ...LIVE, connectHost: "connect.other.example" },
      { ...LIVE, gatewayHost: "other.execute-api.us-east-1.amazonaws.com" },
    ]) {
      parameter(value);
      expect(await serversOn(DOMAIN), JSON.stringify(value)).toEqual([`https://${GATEWAY}`]);
    }
  });

  // Another server's name would make a program drop a connection that works.
  it("names no server while the parameter cannot be read (ACCESS-867)", async () => {
    ssm.on(GetParameterCommand, { Name: PARAMETER }).rejects(new Error("throttled"));
    __resetConnectAddressForTests();
    expect((await describedOn(DOMAIN)).statusCode).toBeGreaterThanOrEqual(500);
    expect(await serversOn(CLOUDFRONT)).toEqual([`https://${GATEWAY}`]);
  });
});

describe("the parameter's value", () => {
  it("names two hosts of the expected form, or nothing", () => {
    expect(parseConnectAddress(JSON.stringify(LIVE))).toEqual(LIVE);
    for (const bad of [
      "",
      "[]",
      "3",
      JSON.stringify({ connectHost: CONNECT, forwards: true }),
      JSON.stringify({ ...LIVE, forwards: "true" }),
      JSON.stringify({ ...LIVE, connectHost: "connect." }),
      JSON.stringify({ ...LIVE, connectHost: "connect.a.b:443" }),
      JSON.stringify({ ...LIVE, connectHost: "connect.a.b\r\nX: y" }),
      JSON.stringify({ ...LIVE, connectHost: "user@connect.a.b" }),
      JSON.stringify({ ...LIVE, gatewayHost: "" }),
    ]) {
      expect(parseConnectAddress(bad), bad).toBeNull();
    }
  });
});

describe("two copies of the function during a switch", () => {
  /** A copy of the module with a memory of its own. */
  const copy = async () => {
    vi.resetModules();
    return import("../src/connect-address.js");
  };
  type Copy = Awaited<ReturnType<typeof copy>>;
  type Write = { at: number; value: object | null };
  const START = Date.UTC(2026, 0, 1);

  /** Follow the gateway's link at `at`, on two copies that last read the parameter earlier. */
  async function follow(
    copies: [Copy, Copy],
    writes: Write[],
    { at, late, ages }: { at: number; late: number; ages: [number, number] },
  ): Promise<string> {
    // Parameter Store answers with the value that it held `late` ms ago.
    const store = {
      send: async () => {
        const value = writes.filter((w) => w.at <= Date.now() - START - late).at(-1)!.value;
        if (!value) throw new ParameterNotFound({ message: "not found", $metadata: {} });
        return { Parameter: { Value: JSON.stringify(value) } };
      },
    } as unknown as SSMClient;
    for (const [i, one] of copies.entries()) {
      one.__resetConnectAddressForTests();
      vi.setSystemTime(START + at - ages[i]!);
      await one.readConnectAddress(store, PARAMETER);
    }
    vi.setSystemTime(START + at);
    const place = (i: 0 | 1, host: string) =>
      copies[i].consentPlace({ host, method: "GET", rawPath: "/connections", rawQuery: "" }, () =>
        copies[i].readConnectAddress(store, PARAMETER),
      );
    const first = await place(0, GATEWAY);
    return first.kind === "forward" ? `forward, ${(await place(1, CONNECT)).kind}` : first.kind;
  }

  const OFF = { ...LIVE, forwards: false };
  const AGES = [0, 200, 999, 5_000, 30_000, CONNECT_ADDRESS_TTL_MS - 1];

  it("opens a page for every link, also with a late Parameter Store (CLOUD-SETUP-869)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const copies: [Copy, Copy] = [await copy(), await copy()];
    const wait = CONNECT_ADDRESS_SWITCH_WAIT_MS;
    const before = -10 * wait;
    const setup: Write[] = [
      { at: before, value: null },
      { at: 0, value: OFF },
      { at: wait, value: LIVE },
    ];
    const removal: Write[] = [
      { at: before, value: LIVE },
      { at: 0, value: OFF },
      { at: wait, value: null },
    ];
    for (const [name, writes] of Object.entries({ setup, removal })) {
      const seen = new Set<string>();
      for (const late of [0, 5_000]) {
        for (const since of [0, wait]) {
          for (const after of [0, 200, 999, 1_000, 5_000, 30_000, 64_999]) {
            for (const first of AGES) {
              for (const second of AGES) {
                const at = since + after;
                const answer = await follow(copies, writes, { at, late, ages: [first, second] });
                const where = `${name}, ${at} ms, ${late} ms late, read ${first} and ${second} ms ago`;
                expect(["here", "forward, here"], where).toContain(answer);
                // The address itself goes right after the parameter.
                if (name === "removal" && at >= wait) expect(answer, where).toBe("here");
                seen.add(answer);
              }
            }
          }
        }
      }
      expect([...seen].sort(), name).toEqual(["forward, here", "here"]);
    }
  });
});
