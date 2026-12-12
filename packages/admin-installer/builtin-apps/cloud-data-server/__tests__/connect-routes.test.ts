/**
 * The consent and connections pages, end to end against a fake Cognito and a
 * scripted database: a consent signs in, creates one row with its own sealed
 * refresh token, and shows a token that verifies; the list signs in, shows
 * the rows, and revokes one at the database and at Cognito.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleConnectRoute,
  isConnectRoute,
  sameOriginPost,
  type ConnectDeps,
  type ConnectRequest,
  type ConnectResponse,
} from "../src/connect-routes.js";
import {
  delegationSigningKeyFromPem,
  openRefreshToken,
  verifyDelegationToken,
} from "../src/delegation-tokens.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { accountAppDeps } from "./account-apps-deps.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import {
  installUserTokenFixture,
  mintTestUserToken,
  TEST_POOL_ID,
  TEST_REGION,
  TEST_USER_ID,
} from "./user-token.js";

const HOST = "abc123.execute-api.us-east-1.amazonaws.com";
const COGNITO = "teststack.auth.us-east-1.amazoncognito.com";
const CONNECTORS = "test-connectors-client";
const key = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);

let db: FakeDsql;
let cognitoCalls: { url: string; body: URLSearchParams }[];
let groups: string[];
/** The installed apps that serve outside clients. */
let apps: { appId: string; name: string; delegatedPaths: string[] }[];

function deps(): ConnectDeps {
  return {
    pool: { region: TEST_REGION, userPoolId: TEST_POOL_ID, userPoolClientId: CONNECTORS },
    cognitoDomain: COGNITO,
    host: HOST,
    signingKey: async () => key,
    db: async () => db.createClient({ hostname: "x", region: "x" }),
    connectableApps: async () => apps,
    ...accountAppDeps(() => db.createClient({ hostname: "x", region: "x" })),
    viewerHosts: async () => ["cloud.example.com"],
    publicHost: async () => "cloud.example.com",
    groupsMayUseData: (g) => g.includes("starkeep-users"),
    forgetDelegation: () => {},
    fetch: async (input, init) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      cognitoCalls.push({ url, body });
      if (url.endsWith("/oauth2/token")) {
        return new Response(
          JSON.stringify({
            id_token: await mintTestUserToken({ aud: CONNECTORS, "cognito:groups": groups }),
            refresh_token: `refresh-for-${body.get("code")}`,
          }),
          { status: 200 },
        );
      }
      return new Response("", { status: 200 });
    },
  };
}

function req(over: Partial<ConnectRequest>): ConnectRequest {
  return {
    method: "GET",
    rawPath: "/connect",
    query: {},
    headers: {},
    cookieHeader: undefined,
    body: "",
    ...over,
  };
}

/** Cookie name=value pairs a response sets, for the next request. */
function jar(res: ConnectResponse, prior = ""): string {
  const set = Object.fromEntries(
    prior
      .split("; ")
      .filter(Boolean)
      .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]),
  );
  for (const c of res.cookies ?? []) {
    const pair = c.split(";", 1)[0]!;
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (/Max-Age=0/.test(c)) delete set[name];
    else set[name] = value;
  }
  return Object.entries(set)
    .map(([n, v]) => `${n}=${v}`)
    .join("; ");
}

function csrfOf(res: ConnectResponse): string {
  return /name="csrf" value="([^"]+)"/.exec(res.body)![1]!;
}

beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await installUserTokenFixture();
});

beforeEach(() => {
  db = new FakeDsql();
  db.on(/insert into "delegation"\."grants"/, []);
  // The connections page's background jobs: none, unless a case scripts some.
  db.otherwise(/from "delegation"\."jobs"/, []);
  cognitoCalls = [];
  groups = ["starkeep-users"];
  apps = [{ appId: "probe", name: "Probe", delegatedPaths: ["/mcp"] }];
});

/** The session cookie that a finished sign-in leaves for the consent form and the list. */
async function session(): Promise<string> {
  const token = await mintTestUserToken({
    aud: CONNECTORS,
    "cognito:groups": ["starkeep-users"],
  });
  return `sk_connections=${token}`;
}

async function consent(form: Record<string, string>) {
  let cookies = await session();
  const page = await handleConnectRoute(
    req({ query: { app: "probe", client: "Claude Code" }, cookieHeader: cookies }),
    deps(),
  );
  cookies = jar(page, cookies);
  const approve = await handleConnectRoute(
    req({
      method: "POST",
      rawPath: "/connect/approve",
      headers: { "sec-fetch-site": "same-origin" },
      cookieHeader: cookies,
      body: new URLSearchParams({ csrf: csrfOf(page), ...form }).toString(),
    }),
    deps(),
  );
  cookies = jar(approve, cookies);
  return { page, approve, cookies };
}

describe("the consent flow", () => {
  it("defaults to read and 90 days, and keeps the page out of frames", async () => {
    const page = await handleConnectRoute(
      req({ query: { app: "probe" }, cookieHeader: await session() }),
      deps(),
    );
    expect(page.statusCode).toBe(200);
    expect(page.body).toMatch(/value="read" checked/);
    expect(page.body).toMatch(/<option value="90" selected>/);
    expect(page.headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("signs in through the connectors client, with PKCE", async () => {
    const { approve } = await consent({
      client: "Claude Code",
      app: "probe",
      mode: "read",
      days: "90",
    });
    expect(approve.statusCode).toBe(302);
    const to = new URL(approve.headers.Location!);
    expect(to.host).toBe(COGNITO);
    expect(to.searchParams.get("client_id")).toBe(CONNECTORS);
    expect(to.searchParams.get("redirect_uri")).toBe(`https://${HOST}/connect/callback`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("creates one row with its own sealed refresh token and shows a token once", async () => {
    const { approve, cookies } = await consent({
      client: "Claude Code",
      app: "probe",
      mode: "readwrite",
      days: "30",
    });
    const state = new URL(approve.headers.Location!).searchParams.get("state")!;
    const done = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
      deps(),
    );
    expect(done.statusCode).toBe(200);
    const insert = db.calls(/insert into "delegation"\."grants"/);
    expect(insert).toHaveLength(1);
    const values = insert[0]!.values;
    expect(values).toContain(TEST_USER_ID);
    expect(values).toContain("readwrite");
    // The refresh token is stored sealed, never in the clear.
    expect(values).not.toContain("refresh-for-c1");
    const id = values[0] as string;
    const sealed = values.find((v) => typeof v === "string" && v.length > 40 && v !== id) as string;
    expect(openRefreshToken(key.refreshKey, id, sealed)).toBe("refresh-for-c1");

    const shown = /<textarea readonly>([^<]+)<\/textarea>/.exec(done.body)![1]!;
    expect(verifyDelegationToken(shown, key)).toMatchObject({
      sub: TEST_USER_ID,
      aud: "probe",
      sk_dlg: id,
      sk_mode: "readwrite",
      sk_channel: "app",
    });
    // The pending cookie is cleared, so a reload cannot mint a second token.
    expect(jar(done, cookies)).not.toContain("sk_connect=");
  });

  it("refuses a cross-site form post", async () => {
    const page = await handleConnectRoute(req({ cookieHeader: await session() }), deps());
    const res = await handleConnectRoute(
      req({
        method: "POST",
        rawPath: "/connect/approve",
        headers: { "sec-fetch-site": "cross-site" },
        cookieHeader: jar(page),
        body: new URLSearchParams({
          csrf: csrfOf(page),
          client: "x",
          app: "probe",
          mode: "read",
          days: "90",
        }).toString(),
      }),
      deps(),
    );
    expect(res.statusCode).toBe(403);
  });

  it("refuses a post without the page's CSRF token", async () => {
    const res = await handleConnectRoute(
      req({
        method: "POST",
        rawPath: "/connect/approve",
        headers: { "sec-fetch-site": "same-origin" },
        body: "client=x&app=probe&mode=read&days=90&csrf=guess",
      }),
      deps(),
    );
    expect(res.statusCode).toBe(403);
  });

  it("refuses an app that serves no outside clients, and an odd expiry", async () => {
    expect(
      (await consent({ client: "x", app: "photos", mode: "read", days: "90" })).approve.statusCode,
    ).toBe(404);
    expect(
      (await consent({ client: "x", app: "probe", mode: "read", days: "10000" })).approve
        .statusCode,
    ).toBe(400);
  });

  it("refuses a callback whose state does not match, and creates nothing", async () => {
    const { cookies } = await consent({ client: "x", app: "probe", mode: "read", days: "90" });
    const res = await handleConnectRoute(
      req({
        rawPath: "/connect/callback",
        query: { state: "other", code: "c1" },
        cookieHeader: cookies,
      }),
      deps(),
    );
    expect(res.statusCode).toBe(400);
    expect(db.calls(/insert/)).toHaveLength(0);
  });

  it("refuses a callback for an app uninstalled since the form, and creates nothing", async () => {
    const { approve, cookies } = await consent({
      client: "x",
      app: "probe",
      mode: "read",
      days: "90",
    });
    const state = new URL(approve.headers.Location!).searchParams.get("state")!;
    const res = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
      { ...deps(), connectableApps: async () => [] },
    );
    expect(res.statusCode).toBe(404);
    expect(db.calls(/insert/)).toHaveLength(0);
    expect(cognitoCalls.some((c) => c.url.endsWith("/oauth2/revoke"))).toBe(true);
  });

  it("refuses an account with no data library and ends its refresh token", async () => {
    groups = [];
    const { approve, cookies } = await consent({
      client: "x",
      app: "probe",
      mode: "read",
      days: "90",
    });
    const state = new URL(approve.headers.Location!).searchParams.get("state")!;
    const res = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
      deps(),
    );
    expect(res.statusCode).toBe(403);
    expect(db.calls(/insert/)).toHaveLength(0);
    expect(cognitoCalls.some((c) => c.url.endsWith("/oauth2/revoke"))).toBe(true);
  });
});

describe("signing in before the consent form (ACCESS-270)", () => {
  /** Open `/connect` with no session and finish the sign-in; answer the last response. */
  async function signInFrom(query: Record<string, string>) {
    const start = await handleConnectRoute(req({ query }), deps());
    expect(start.statusCode).toBe(302);
    expect(new URL(start.headers.Location!).host).toBe(COGNITO);
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const back = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: jar(start) }),
      deps(),
    );
    return { back, cookies: jar(back, jar(start)) };
  }

  it("signs the member in first and returns to the same form", async () => {
    const { back, cookies } = await signInFrom({ app: "probe", client: "Claude & co" });
    expect(back.statusCode).toBe(302);
    expect(back.headers.Location).toBe("/connect?app=probe&client=Claude+%26+co");
    // Only the sign-in's ID token stays, in cookies for the two pages alone.
    expect(cognitoCalls.filter((c) => c.url.endsWith("/oauth2/revoke"))).toHaveLength(1);
    const paths = back
      .cookies!.filter((c) => c.startsWith("sk_connections="))
      .map((c) => /Path=([^;]+)/.exec(c)![1]);
    expect(paths.sort()).toEqual(["/connect", "/connections"]);

    const form = await handleConnectRoute(
      req({ query: { app: "probe", client: "Claude & co" }, cookieHeader: cookies }),
      deps(),
    );
    expect(form.statusCode).toBe(200);
    expect(form.body).toContain('value="Claude &amp; co"');
  });

  it("returns to the form and nowhere else, whatever the link says", async () => {
    const { back } = await signInFrom({ app: "//evil.example/x", client: "", next: "/apps/x/" });
    expect(back.headers.Location).toBe("/connect");
  });
});

describe("an account that may not use every app", () => {
  const revokes = () => cognitoCalls.filter((c) => c.url.endsWith("/oauth2/revoke"));

  beforeEach(() => {
    apps = [
      { appId: "photos", name: "Photos", delegatedPaths: ["/mcp"] },
      { appId: "planner", name: "Planner", delegatedPaths: ["/mcp"] },
      { appId: "probe", name: "Probe", delegatedPaths: ["/mcp"] },
    ];
    db.on(/"app_registry"/, () => [{ name: "Planner" }]);
  });

  it("chooses only among the apps it may use (ACCESS-270)", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos", "probe"));
    const form = await handleConnectRoute(req({ cookieHeader: await session() }), deps());
    expect(form.statusCode).toBe(200);
    const offered = [...form.body.matchAll(/<option value="([a-z]+)"/g)].map((m) => m[1]);
    expect(offered).toEqual(["photos", "probe"]);
  });

  it("sees the refusal for a link that names another app, and never a form for a different one", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos", "probe"));
    const page = await handleConnectRoute(
      req({ query: { app: "planner" }, cookieHeader: await session() }),
      deps(),
    );
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain("This account cannot use Planner on this cloud.");
    expect(page.body).not.toContain("<form");
  });

  it("sees why there is no form when it may use none of them", async () => {
    db.on(ACCOUNT_APPS, onlyApps());
    const page = await handleConnectRoute(req({ cookieHeader: await session() }), deps());
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain("This account cannot use any app that serves outside clients.");
    expect(page.body).not.toContain("<form");
  });

  it("gets no token for an app that it lost after opening the form, and the sign-in ends", async () => {
    const { approve, cookies } = await consent({
      client: "x",
      app: "planner",
      mode: "read",
      days: "90",
    });
    __resetAccountAppsForTests();
    db.on(ACCOUNT_APPS, onlyApps("photos"));
    const state = new URL(approve.headers.Location!).searchParams.get("state")!;
    const res = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
      deps(),
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain("This account cannot use Planner on this cloud.");
    expect(res.body).toContain('href="/connections"');
    expect(db.calls(/insert/)).toHaveLength(0);
    expect(revokes().map((c) => c.body.get("token"))).toEqual(["refresh-for-c1"]);
    expect(jar(res, cookies)).not.toContain("sk_connect=");
  });

  it("is asked to try again, and is never told that it has no access, while the check fails", async () => {
    const { approve, cookies } = await consent({
      client: "x",
      app: "planner",
      mode: "read",
      days: "90",
    });
    __resetAccountAppsForTests();
    db.on(ACCOUNT_APPS, () => {
      throw new Error("too many connections");
    });
    db.on(/select .* from "delegation"\."grants" where "user_id"/, [grantRow("dlg-1", "planner")]);
    const state = new URL(approve.headers.Location!).searchParams.get("state")!;
    for (const request of [
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
      req({ cookieHeader: await session() }),
      req({ query: { app: "planner" }, cookieHeader: await session() }),
      req({ rawPath: "/connections", cookieHeader: await session() }),
    ]) {
      const res = await handleConnectRoute(request, deps());
      expect(res.statusCode, request.rawPath).toBe(503);
      expect(res.body).toContain("Try again.");
      expect(res.body).not.toMatch(/No access|cannot use/);
    }
    expect(db.calls(/insert/)).toHaveLength(0);
  });

  it("keeps a lost app's token on the connections page with its status and Revoke (ACCESS-272)", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos"));
    db.on(/select .* from "delegation"\."grants" where "user_id"/, [
      grantRow("dlg-1", "planner"),
      grantRow("dlg-2", "photos"),
      { ...grantRow("dlg-3", "planner"), revoked_at_ms: String(Date.now()) },
    ]);
    const list = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: await session() }),
      deps(),
    );
    const rows = list.body.split("<tr>").filter((r) => r.includes("<td>"));
    expect(rows.map((r) => /<td>(No access|Active|Revoked)<\/td>/.exec(r)?.[1])).toEqual([
      "No access",
      "Active",
      "Revoked",
    ]);
    expect(rows[0]).toContain('action="/connections/dlg-1/revoke"');
  });
});

/** A live token's row, as the connections page reads it. */
function grantRow(id: string, appId: string) {
  return {
    id,
    user_id: TEST_USER_ID,
    app_id: appId,
    channel: "app",
    mode: "read",
    client_name: "My script",
    cognito_refresh_ciphertext: "x",
    created_at_ms: String(Date.now()),
    expires_at_ms: String(Date.now() + 86_400_000),
    revoked_at_ms: null,
    last_used_at_ms: null,
    last_write_at_ms: null,
    client_id: null,
    redirect_host: null,
  };
}

describe("the connections list", () => {
  async function signedIn(): Promise<string> {
    const start = await handleConnectRoute(req({ rawPath: "/connections" }), deps());
    expect(start.statusCode).toBe(302);
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const back = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c9" }, cookieHeader: jar(start) }),
      deps(),
    );
    expect(back.statusCode).toBe(302);
    expect(back.headers.Location).toBe("/connections");
    // The list needs no refresh token, so the one it got ends at once.
    expect(cognitoCalls.filter((c) => c.url.endsWith("/oauth2/revoke"))).toHaveLength(1);
    return jar(back, jar(start));
  }

  it("lists the user's rows and revokes one at the database and at Cognito", async () => {
    const cookies = await signedIn();
    const live = {
      id: "dlg-1",
      user_id: TEST_USER_ID,
      app_id: "probe",
      channel: "app",
      mode: "read",
      client_name: "Claude <Code>",
      cognito_refresh_ciphertext: (await import("../src/delegation-tokens.js")).sealRefreshToken(
        key.refreshKey,
        "dlg-1",
        "refresh-dlg-1",
      ),
      created_at_ms: String(Date.now()),
      expires_at_ms: String(Date.now() + 86_400_000),
      revoked_at_ms: null,
      last_used_at_ms: null,
      last_write_at_ms: null,
    };
    db.on(/select .* from "delegation"\."grants" where "user_id"/, [live]);
    db.on(/update "delegation"\."grants"/, [{ ...live, revoked_at_ms: String(Date.now()) }]);
    db.on(/update "delegation"\."refresh_tokens"/, []);

    const list = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: cookies }),
      deps(),
    );
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain("Claude &lt;Code&gt;");
    expect(list.body).toContain('action="/connections/dlg-1/revoke"');

    const revoked = await handleConnectRoute(
      req({
        method: "POST",
        rawPath: "/connections/dlg-1/revoke",
        headers: { "sec-fetch-site": "same-origin" },
        cookieHeader: jar(list, cookies),
        body: `csrf=${csrfOf(list)}`,
      }),
      deps(),
    );
    expect(revoked.statusCode).toBe(302);
    const update = db.calls(/update "delegation"\."grants"/)[0]!;
    expect(update.values).toContain(TEST_USER_ID);
    // An OAuth client's refresh tokens end with the delegation.
    expect(db.calls(/update "delegation"\."refresh_tokens"/)[0]!.values).toContain("dlg-1");
    const revokes = cognitoCalls.filter((c) => c.url.endsWith("/oauth2/revoke"));
    expect(revokes.at(-1)!.body.get("token")).toBe("refresh-dlg-1");
  });

  // STA-153: the page shows a run's message only after a failed run.
  it.fails("shows a successful run's message beside the run (APP-DATA-157)", async () => {
    const cookies = await signedIn();
    const finished = Date.UTC(2026, 11, 10, 6, 0, 4);
    db.on(/select .* from "delegation"\."grants" where "user_id"/, []);
    db.on(/from "delegation"\."jobs"/, [
      {
        id: "job-1",
        user_id: TEST_USER_ID,
        app_id: "planner",
        job: "fetch-workouts",
        mode: "readwrite",
        time_zone: "Europe/Berlin",
        time_of_day: "07:00",
        cognito_refresh_ciphertext: "x",
        created_at_ms: String(finished - 86_400_000),
        updated_at_ms: String(finished),
        revoked_at_ms: null,
        next_due_at_ms: String(finished + 86_400_000),
        lease_id: null,
        lease_until_ms: null,
        last_started_at_ms: String(finished - 4_000),
        last_finished_at_ms: String(finished),
        last_status: "ok",
        last_message: "3 new workouts",
        attention: null,
        failures: 0,
      },
    ]);

    const list = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: cookies }),
      deps(),
    );

    expect(list.statusCode).toBe(200);
    const row = /<tr><td>planner<\/td>.*?<\/tr>/s.exec(list.body)![0];
    const lastRun = /<td>(Succeeded on .*?)<\/td>/s.exec(row)?.[1];
    expect(lastRun).toContain(`Succeeded on ${new Date(finished).toUTCString()}`);
    expect(lastRun).toContain("3 new workouts");
  });
});

describe("the connections list's OAuth rows", () => {
  it("shows the client's hosts beside the name it chose", async () => {
    const start = await handleConnectRoute(req({ rawPath: "/connections" }), deps());
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const back = await handleConnectRoute(
      req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: jar(start) }),
      deps(),
    );
    const row = (over: Record<string, unknown>) => ({
      user_id: TEST_USER_ID,
      app_id: "probe",
      channel: "app",
      mode: "read",
      cognito_refresh_ciphertext: "x",
      created_at_ms: String(Date.now()),
      expires_at_ms: String(Date.now() + 86_400_000),
      revoked_at_ms: null,
      last_used_at_ms: null,
      last_write_at_ms: null,
      client_id: null,
      redirect_host: null,
      ...over,
    });
    db.on(/select .* from "delegation"\."grants" where "user_id"/, [
      row({
        id: "dlg-oauth",
        client_name: "Example <Assistant>",
        client_id: "https://client.example/oauth/metadata.json",
        redirect_host: "127.0.0.1:53124",
      }),
      row({ id: "dlg-pat", client_name: "My script" }),
    ]);
    const list = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: jar(back, jar(start)) }),
      deps(),
    );
    expect(list.body).toContain(
      "Example &lt;Assistant&gt;<br><small>Identified by <code>client.example</code>, " +
        "sent to <code>127.0.0.1:53124</code></small>",
    );
    expect(list.body).toContain("<td>My script</td>");
  });
});

describe("helpers", () => {
  it("names only the consent, OAuth and connections routes", () => {
    expect(isConnectRoute("GET", "/connect")).toBe(true);
    expect(isConnectRoute("GET", "/connect/authorize")).toBe(true);
    expect(isConnectRoute("POST", "/connect/authorize/approve")).toBe(true);
    expect(isConnectRoute("POST", "/connect/token")).toBe(true);
    expect(isConnectRoute("GET", "/connect/token")).toBe(false);
    expect(isConnectRoute("POST", "/connections/abc/revoke")).toBe(true);
    expect(isConnectRoute("GET", "/connections/abc/revoke")).toBe(false);
    expect(isConnectRoute("DELETE", "/connect")).toBe(false);
  });

  it("treats a missing Sec-Fetch-Site as same-origin only with a matching Origin", () => {
    expect(sameOriginPost({ origin: `https://${HOST}` }, HOST)).toBe(true);
    expect(sameOriginPost({ origin: "https://evil.example" }, HOST)).toBe(false);
    expect(sameOriginPost({}, HOST)).toBe(false);
  });
});
