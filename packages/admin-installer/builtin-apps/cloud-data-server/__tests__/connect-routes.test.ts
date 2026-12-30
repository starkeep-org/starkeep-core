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
import { CONSENT_ROUTES } from "@starkeep/protocol-primitives";
import { ACCOUNT_APPS_WAIT_MS } from "../src/account-apps.js";
import { resetAuthorizationCleanup, REVOKE_WAIT_MS } from "../src/connect-pages.js";
import { AUTHORIZATION_TTL_MS } from "../src/delegation-store.js";
import { accountAppDeps } from "./account-apps-deps.js";
import { cookieCases } from "../../../../app-client/__tests__/cookie-cases.js";
import { ACCOUNT_APPS, FakeDsql, keepAuthorizations, onlyApps } from "./fake-dsql.js";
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
/** The sign-ins that wait for an answer, by ID. */
let held: Map<string, Record<string, unknown>>;
let cognitoCalls: { url: string; body: URLSearchParams }[];
let groups: string[];
/** The installed apps that serve outside clients. */
let apps: { appId: string; name: string; delegatedPaths: string[] }[];

function deps(): ConnectDeps {
  return {
    pool: { region: TEST_REGION, userPoolId: TEST_POOL_ID, userPoolClientId: CONNECTORS },
    cognitoDomain: COGNITO,
    host: HOST,
    gatewayHost: HOST,
    signingKey: async () => key,
    db: async () => db.createClient({ hostname: "x", region: "x" }),
    connectableApps: async () => apps,
    ...accountAppDeps(() => db.createClient({ hostname: "x", region: "x" })),
    viewerHosts: async () => ["cloud.example.com"],
    publicHost: async () => "cloud.example.com",
    forgetDelegation: () => {},
    fetch: async (input, init) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      cognitoCalls.push({ url, body });
      if (url.endsWith("/oauth2/token")) {
        return new Response(
          JSON.stringify({
            id_token: await mintTestUserToken({
              aud: CONNECTORS,
              "cognito:groups": groups,
              email: "ada@example.com",
            }),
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
  resetAuthorizationCleanup();
  db = new FakeDsql();
  held = keepAuthorizations(db);
  db.on(/insert into "delegation"\."grants"/, []);
  // The connections page's background jobs: none, unless a case scripts some.
  db.otherwise(/from "delegation"\."jobs"/, []);
  cognitoCalls = [];
  groups = ["starkeep-users"];
  apps = [{ appId: "probe", name: "Probe", delegatedPaths: ["/mcp"] }];
});

/** Open the consent page's link and sign in; answer the page that asks. */
async function signIn(after: Partial<ConnectDeps> = {}, prior = "") {
  const start = await handleConnectRoute(
    req({ query: { app: "probe", client: "Claude <Code>" } }),
    deps(),
  );
  expect(start.statusCode).toBe(302);
  const cookies = jar(start, prior);
  const state = new URL(start.headers.Location!).searchParams.get("state")!;
  const page = await handleConnectRoute(
    req({ rawPath: "/connect/callback", query: { state, code: "c1" }, cookieHeader: cookies }),
    { ...deps(), ...after },
  );
  return { start, page, cookies: jar(page, cookies) };
}

const READ_PROBE = { client: "x", app: "probe", mode: "read", days: "90" };

/** Post the page's form, as the member's click does. */
async function answer(
  asked: { page: ConnectResponse; cookies: string },
  form: Record<string, string> = READ_PROBE,
  after: Partial<ConnectDeps> = {},
  headers: Record<string, string> = { "sec-fetch-site": "same-origin" },
): Promise<ConnectResponse> {
  const authorization = /name="authorization" value="([^"]+)"/.exec(asked.page.body)![1]!;
  return await handleConnectRoute(
    req({
      method: "POST",
      rawPath: "/connect/approve",
      headers,
      cookieHeader: asked.cookies,
      body: new URLSearchParams({ csrf: csrfOf(asked.page), authorization, ...form }).toString(),
    }),
    { ...deps(), ...after },
  );
}

const grants = () => db.calls(/insert into "delegation"\."grants"/);
const revoked = () =>
  cognitoCalls.filter((c) => c.url.endsWith("/oauth2/revoke")).map((c) => c.body.get("token"));

describe("the consent flow", () => {
  it("signs in first, through the connectors client, with PKCE", async () => {
    const { start } = await signIn();
    const to = new URL(start.headers.Location!);
    expect(to.host).toBe(COGNITO);
    expect(to.searchParams.get("client_id")).toBe(CONNECTORS);
    expect(to.searchParams.get("redirect_uri")).toBe(`https://${HOST}/connect/callback`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("names the account and creates nothing before the member's click (ACCESS-885)", async () => {
    const { page } = await signIn();
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("<dt>Signed in as</dt><dd>ada@example.com</dd>");
    expect(page.body).not.toContain("skd_");
    expect(grants()).toHaveLength(0);
    expect([...held.values()]).toMatchObject([{ user_id: TEST_USER_ID, code_hash: null }]);
  });

  it("fills in the link's app and program, read and 90 days, and stays out of frames", async () => {
    apps.push({ appId: "photos", name: "Photos", delegatedPaths: ["/mcp"] });
    const { page } = await signIn();
    expect(page.body).toMatch(/<option value="probe" selected>/);
    expect(page.body).toContain('value="Claude &lt;Code&gt;"');
    expect(page.body).toMatch(/value="read" checked/);
    expect(page.body).toMatch(/<option value="90" selected>/);
    expect(page.headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("creates one row with its own sealed refresh token and shows a token once", async () => {
    const asked = await signIn();
    const form = { client: "Claude Code", app: "probe", mode: "readwrite", days: "30" };
    const done = await answer(asked, form);
    expect(done.statusCode, done.body).toBe(200);
    expect(grants()).toHaveLength(1);
    const values = grants()[0]!.values;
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
    // A second post of the same page creates no second token.
    const again = await answer(asked, form);
    expect(again.statusCode).toBe(400);
    expect(again.body).toContain("already answered");
    expect(grants()).toHaveLength(1);
  });

  it("acts for the account that the page named, whatever cookies arrive with the click", async () => {
    const asked = await signIn();
    const other = await mintTestUserToken({ aud: CONNECTORS, sub: "someone-else" });
    const cookies = `${asked.cookies}; __Host-sk_connections=${other}`;
    expect((await answer({ ...asked, cookies })).statusCode).toBe(200);
    expect(grants()[0]!.values).toContain(TEST_USER_ID);
    expect(grants()[0]!.values).not.toContain("someone-else");
  });

  it("refuses a form post from another site or another name under the domain", async () => {
    const asked = await signIn();
    for (const site of ["cross-site", "same-site", "none"]) {
      const res = await answer(asked, READ_PROBE, {}, { "sec-fetch-site": site });
      expect(res.statusCode, site).toBe(403);
    }
    expect(grants()).toHaveLength(0);
  });

  it("refuses a post without the page's CSRF token", async () => {
    expect((await answer(await signIn(), { ...READ_PROBE, csrf: "guess" })).statusCode).toBe(403);
    expect(grants()).toHaveLength(0);
  });

  it("refuses a page that a newer one replaced, and one that waited too long", async () => {
    const first = await signIn();
    const second = await signIn({}, first.cookies);
    const replaced = await answer({ ...first, cookies: second.cookies });
    expect(replaced.statusCode).toBe(400);
    expect(replaced.body).toContain("replaced by a newer one");
    const late = await answer(second, READ_PROBE, {
      now: () => Date.now() + AUTHORIZATION_TTL_MS + 1000,
    });
    expect(late.statusCode).toBe(400);
    expect(late.body).toContain("Open the consent page again.");
    expect(grants()).toHaveLength(0);
  });

  it("refuses a program's request that is posted as a token's form", async () => {
    const asked = await signIn();
    Object.assign([...held.values()][0]!, { client_id: "https://client.example/metadata.json" });
    expect((await answer(asked)).statusCode).toBe(400);
    expect(grants()).toHaveLength(0);
  });

  it("refuses an app that serves no outside clients, and an odd expiry", async () => {
    expect((await answer(await signIn(), { ...READ_PROBE, app: "photos" })).statusCode).toBe(404);
    expect((await answer(await signIn(), { ...READ_PROBE, days: "10000" })).statusCode).toBe(400);
    expect(grants()).toHaveLength(0);
  });

  it("refuses a callback whose state does not match, and keeps no sign-in", async () => {
    const start = await handleConnectRoute(req({}), deps());
    const res = await handleConnectRoute(
      req({
        rawPath: "/connect/callback",
        query: { state: "other", code: "c1" },
        cookieHeader: jar(start),
      }),
      deps(),
    );
    expect(res.statusCode).toBe(400);
    expect(db.calls(/insert/)).toHaveLength(0);
  });

  it("shows no sentence that the address of the return brings along", async () => {
    const start = await handleConnectRoute(req({}), deps());
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const res = await handleConnectRoute(
      req({
        rawPath: "/connect/callback",
        query: { state, error: "access_denied", error_description: "Call 555-0100 to go on." },
        cookieHeader: jar(start),
      }),
      deps(),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("Sign-in did not finish. Start again.");
    expect(res.body).not.toContain("555-0100");
    expect(cognitoCalls).toEqual([]);
  });

  it("refuses an app uninstalled since the page opened, and ends the sign-in (ACCESS-133)", async () => {
    const res = await answer(await signIn(), READ_PROBE, { connectableApps: async () => [] });
    expect(res.statusCode).toBe(404);
    expect(grants()).toHaveLength(0);
    expect(revoked()).toEqual(["refresh-for-c1"]);
  });

  it("ends a sign-in that nobody answered, at a later visit", async () => {
    const { page } = await signIn();
    const id = /name="authorization" value="([^"]+)"/.exec(page.body)![1]!;
    const expired = held.get(id)!;
    db = new FakeDsql().on(/delete .* where "expires_at_ms" <=/, [expired]);
    resetAuthorizationCleanup();
    await handleConnectRoute(req({}), deps());
    expect(revoked()).toEqual(["refresh-for-c1"]);
  });

  it("ends many unanswered sign-ins without a longer wait for the next visitor", async () => {
    const { page } = await signIn();
    const id = /name="authorization" value="([^"]+)"/.exec(page.body)![1]!;
    const expired = Array.from({ length: 12 }, () => held.get(id)!);
    db = new FakeDsql().on(/delete .* where "expires_at_ms" <=/, expired);
    resetAuthorizationCleanup();
    let asked = 0;
    const silent: Partial<ConnectDeps> = {
      fetch: () => {
        asked++;
        return new Promise(() => {});
      },
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let answered: ConnectResponse | undefined;
      const visit = handleConnectRoute(req({}), { ...deps(), ...silent });
      void visit.then((res) => (answered = res));
      await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(REVOKE_WAIT_MS);
      expect(answered?.statusCode).toBe(302);
      expect(asked).toBe(expired.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the sign-in on a cloud without a signing key, and keeps nothing", async () => {
    const { page, cookies } = await signIn({ signingKey: async () => null });
    expect(page.statusCode).toBe(503);
    expect(db.calls(/insert/)).toHaveLength(0);
    expect(revoked()).toEqual(["refresh-for-c1"]);
    expect(cookies).not.toContain("__Host-sk_connect=");
  });

  it.each<[string, () => Promise<Response>]>([
    ["refuses", async () => new Response("", { status: 500 })],
    ["cannot be reached", () => Promise.reject(new TypeError("fetch failed"))],
    ["does not answer", () => new Promise(() => {})],
  ])("shows its message when the sign-in service %s at the end of a sign-in", async (_, revoke) => {
    const base = deps();
    let asked = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = signIn({
        signingKey: async () => null,
        fetch: (input, init) => {
          if (!String(input).endsWith("/oauth2/revoke")) return base.fetch!(input, init);
          asked = true;
          return revoke();
        },
      });
      await vi.waitFor(() => expect(asked).toBe(true));
      await vi.advanceTimersByTimeAsync(REVOKE_WAIT_MS);
      const { page, cookies } = await pending;
      expect(page.statusCode).toBe(503);
      expect(page.body).toContain("Outside access is not set up on this cloud yet.");
      expect(cookies).not.toContain("__Host-sk_connect=");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("of an account without common data", () => {
    beforeEach(() => {
      groups = [];
      db.on(/^select "name" from "platform"\."app_registry"/, [{ name: "Probe" }]);
    });

    it("refuses an app that nobody chose, and ends the refresh token (ACCESS-511)", async () => {
      const res = await answer(await signIn());
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain("<p>This account cannot use Probe on this cloud.</p>");
      expect(res.body).not.toContain("skd_");
      expect(grants()).toHaveLength(0);
      expect(revoked()).toEqual(["refresh-for-c1"]);
    });

    it("creates a token for a chosen app (ACCESS-532)", async () => {
      db.on(ACCOUNT_APPS, onlyApps("probe"));
      const res = await answer(await signIn());
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain("Token created");
      expect(grants()).toHaveLength(1);
      expect(revoked()).toEqual([]);
    });
  });
});

/** The session cookie of a member who signed in for the connections list. */
async function session(): Promise<string> {
  const token = await mintTestUserToken({
    aud: CONNECTORS,
    "cognito:groups": ["starkeep-users"],
  });
  return `__Host-sk_connections=${token}`;
}

describe("an account that may not use every app", () => {
  beforeEach(() => {
    apps = [
      { appId: "photos", name: "Photos", delegatedPaths: ["/mcp"] },
      { appId: "planner", name: "Planner", delegatedPaths: ["/mcp"] },
      { appId: "probe", name: "Probe", delegatedPaths: ["/mcp"] },
    ];
    db.on(/"app_registry"/, () => [{ name: "Planner" }]);
  });

  const READ_PLANNER = { ...READ_PROBE, app: "planner" };

  it("gets no token for an app that it may not use, and its sign-in ends (ACCESS-270)", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos"));
    const res = await answer(await signIn(), READ_PLANNER);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain("This account cannot use Planner on this cloud.");
    expect(res.body).toContain('href="/connections"');
    expect(grants()).toHaveLength(0);
    expect(revoked()).toEqual(["refresh-for-c1"]);
  });

  it("is asked to try again, and is never told that it has no access, while the check fails", async () => {
    let fails = true;
    db.on(ACCOUNT_APPS, () => {
      if (fails) throw new Error("too many connections");
      return [];
    });
    const asked = await signIn();
    const res = await answer(asked, READ_PLANNER);
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain("Try again.");
    expect(res.body).not.toContain("cannot use");
    expect(grants()).toHaveLength(0);
    // The page keeps its sign-in, so the next click succeeds.
    expect(revoked()).toEqual([]);
    fails = false;
    expect((await answer(asked, READ_PLANNER)).statusCode).toBe(200);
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

describe("the connections page while the check of the account's apps does not answer", () => {
  it("lists each token with its Revoke after a few seconds", async () => {
    db.on(/select .* from "delegation"\."grants" where "user_id"/, [grantRow("dlg-1", "probe")]);
    let asked = false;
    const never = () => {
      asked = true;
      return new Promise<never>(() => {});
    };
    const cookieHeader = await session();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = handleConnectRoute(req({ rawPath: "/connections", cookieHeader }), {
        ...deps(),
        ...accountAppDeps(never),
      });
      await vi.waitFor(() => expect(asked).toBe(true));
      await vi.advanceTimersByTimeAsync(ACCOUNT_APPS_WAIT_MS);
      const page = await pending;
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('action="/connections/dlg-1/revoke"');
      expect(page.body).not.toContain("No access");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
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

  it("names the account whose list it shows (ACCESS-885)", async () => {
    db.on(/from "delegation"\."grants"/, []);
    const list = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: await signedIn() }),
      deps(),
    );
    expect(list.body).toContain("<dt>Signed in as</dt><dd>ada@example.com</dd>");
  });

  it("lists the user's rows and revokes one at the database and at Cognito", async () => {
    await listsAndRevokes("Active");
  });

  // Nobody chose an app for the account, so the page still opens and the token still ends.
  it("lists and revokes for an account without common data and without an app (ACCESS-533)", async () => {
    groups = [];
    await listsAndRevokes("No access");
  });

  async function listsAndRevokes(status: string): Promise<void> {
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
    expect(list.body).toContain(`<td>${status}</td>`);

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
  }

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

describe("a cloud without outside access", () => {
  it("says so on every page, and answers a program's routes as data", async () => {
    for (const { method, path, browserPage, name } of CONSENT_ROUTES) {
      const res = await handleConnectRoute(req({ method, rawPath: path.replace("{id}", "x") }), {
        ...deps(),
        pool: null,
      });
      if (browserPage) {
        expect(res.statusCode, name).toBe(503);
        expect(res.body, name).toContain("Outside access is not set up on this cloud yet.");
      } else {
        expect(res.headers["Content-Type"], name).toContain("application/json");
      }
    }
  });
});

describe("the pages' cookies", () => {
  const PENDING = "__Host-sk_connect";
  const CSRF = "__Host-sk_connect_csrf";
  const SESSION = "__Host-sk_connections";
  const AUTHORIZATION = "__Host-sk_oauth_authz";
  const csrf = "c".repeat(32);

  /**
   * Every header in which the pages must not find `name`, by what differs, in
   * the browser's order, which the gateway alone keeps. The names that only the
   * edge function sees unchanged are not here.
   */
  const absent = (name: string, value: string): [string, string][] =>
    cookieCases(name, value)
      .filter((c) => c.reads === null && !c.edgeOnly)
      .map((c) => [c.label, c.header]);

  const attributes = (res: ConnectResponse, name: string) =>
    (res.cookies ?? []).find((c) => c.startsWith(`${name}=`))?.split("; ");

  it("belong to the whole host, over HTTPS only", async () => {
    const { start, page } = await signIn();
    for (const set of [
      attributes(start, PENDING),
      attributes(page, CSRF),
      attributes(page, AUTHORIZATION),
    ]) {
      expect(set).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]));
      expect(set!.some((a) => a.startsWith("Domain"))).toBe(false);
    }
    expect(attributes(page, PENDING)).toEqual(expect.arrayContaining(["Path=/", "Max-Age=0"]));
    const done = await answer({ page, cookies: jar(page) });
    expect(attributes(done, AUTHORIZATION)).toEqual(expect.arrayContaining(["Max-Age=0"]));
  });

  it("form token: a page sets a new one when none arrives under the exact name", async () => {
    db.on(/from "delegation"\."grants"/, [grantRow("dlg-1", "probe")]);
    const list = `${SESSION}=${(await session()).split("=")[1]}`;
    const open = (cookies: string) =>
      handleConnectRoute(
        req({ rawPath: "/connections", cookieHeader: `${list}; ${cookies}` }),
        deps(),
      );
    expect(csrfOf(await open(`${CSRF}=${csrf}`))).toBe(csrf);
    for (const [label, header] of absent(CSRF, csrf)) {
      const page = await open(header);
      expect(csrfOf(page), label).not.toBe(csrf);
      expect(attributes(page, CSRF), label).toBeDefined();
    }
  });

  it("list session: the page asks for a sign-in when none arrives under the exact name", async () => {
    db.on(/from "delegation"\."grants"/, []);
    const token = (await session()).split("=")[1]!;
    const open = (cookieHeader: string) =>
      handleConnectRoute(req({ rawPath: "/connections", cookieHeader }), deps());
    expect((await open(`${SESSION}=${token}`)).statusCode).toBe(200);
    for (const [label, header] of absent(SESSION, token)) {
      const res = await open(header);
      expect(res.statusCode, label).toBe(302);
      expect(res.headers.Location, label).toContain(COGNITO);
    }
  });

  it("request: an answer without it under the exact name grants nothing", async () => {
    const asked = await signIn();
    const id = [...held.keys()][0]!;
    const csrfPair = `${CSRF}=${csrfOf(asked.page)}`;
    for (const [label, header] of absent(AUTHORIZATION, id)) {
      const res = await answer({ ...asked, cookies: `${csrfPair}; ${header}` });
      expect(res.statusCode, label).toBeGreaterThanOrEqual(400);
      expect(res.body, label).toContain("Open the consent page again.");
      expect(res.body, label).not.toContain("already answered");
      expect(grants(), label).toHaveLength(0);
    }
    const res = await answer({ ...asked, cookies: `${csrfPair}; ${AUTHORIZATION}=${id}` });
    expect(res.statusCode).toBe(200);
  });

  const SIGN_INS: [string, Record<string, unknown>][] = [
    ["a token", { kind: "consent", app: "probe", mode: "read", days: 90, client: "x" }],
    ["a job", { kind: "job", app: "probe", job: "nightly", timeZone: "UTC" }],
    ["a program", { kind: "oauth", params: { client_id: "https://client.example/metadata.json" } }],
    ["the list", { kind: "list" }],
  ];

  it("sign-in for a token: a planted state alone grants nothing, and the page names the account (ACCESS-865)", async () => {
    const pending = { state: "s", verifier: "v".repeat(43), ...SIGN_INS[0]![1] };
    const page = await handleConnectRoute(
      req({
        rawPath: "/connect/callback",
        query: { state: "s", code: "the-code" },
        cookieHeader: `${PENDING}=${Buffer.from(JSON.stringify(pending)).toString("base64url")}`,
      }),
      deps(),
    );
    expect(grants()).toHaveLength(0);
    expect(page.body).toContain("<dt>Signed in as</dt><dd>ada@example.com</dd>");
  });

  it.each(SIGN_INS)(
    "sign-in for %s: a return without its state under the exact name ends there",
    async (_label, fields) => {
      const pending = { state: "the-state", verifier: "v".repeat(43), ...fields };
      const value = Buffer.from(JSON.stringify(pending)).toString("base64url");
      const back = (cookieHeader: string) =>
        handleConnectRoute(
          req({
            rawPath: "/connect/callback",
            query: { state: pending.state, code: "the-code" },
            cookieHeader,
          }),
          {
            ...deps(),
            clients: { fetchDocument: async () => Promise.reject(new Error("offline")) },
          },
        );
      for (const [label, header] of absent(PENDING, value)) {
        const res = await back(header);
        expect(res.statusCode, label).toBe(400);
        expect(res.body, label).toContain("Start again.");
        expect(cognitoCalls, label).toEqual([]);
        expect(db.calls(/insert/), label).toEqual([]);
      }
      // The same state under the exact name goes on to the token exchange.
      await back(`${PENDING}=${value}`);
      expect(cognitoCalls[0]?.url).toBe(`https://${COGNITO}/oauth2/token`);
    },
  );
});
