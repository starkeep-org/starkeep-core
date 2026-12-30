/**
 * The job consent page and the connections page's background jobs, on one
 * real Postgres: turning a job on through managed login writes the
 * enrollment, and the connections page re-times it and turns it off.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  handleConnectRoute,
  type ConnectDeps,
  type ConnectRequest,
  type ConnectResponse,
} from "../../src/connect-routes.js";
import { resetAuthorizationCleanup } from "../../src/connect-pages.js";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import { findDelegation, insertDelegation } from "../../src/delegation-store.js";
import {
  delegationSigningKeyFromPem,
  openRefreshToken,
  sealRefreshToken,
} from "../../src/delegation-tokens.js";
import { NO_LIBRARY_MESSAGE, noAppAccessMessage } from "../../src/job-messages.js";
import { nextDueAt } from "../../src/job-schedule.js";
import { enrollmentId, findEnrollment, stopEnrollment } from "../../src/job-store.js";
import {
  installUserTokenFixture,
  mintTestUserToken,
  TEST_POOL_ID,
  TEST_REGION,
  TEST_USER_ID,
} from "../user-token.js";
import { makeDelegationKeyPem } from "../delegation-key.js";
import { accountAppDeps, storeOnlyApps } from "../account-apps-deps.js";
import { createCloudSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const HOST = "abc123.execute-api.us-east-1.amazonaws.com";
const COGNITO = "teststack.auth.us-east-1.amazoncognito.com";
const CONNECTORS = "test-connectors-client";
const key = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
const ID = enrollmentId(TEST_USER_ID, "probe", "tick");

let pg: PGlite;
let client: DatabaseClient;
let now: number;
let revoked: string[];
let forgotten: string[];
let codeSeq: number;

function deps(): ConnectDeps {
  return {
    pool: { region: TEST_REGION, userPoolId: TEST_POOL_ID, userPoolClientId: CONNECTORS },
    cognitoDomain: COGNITO,
    host: HOST,
    gatewayHost: HOST,
    signingKey: async () => key,
    db: async () => client,
    connectableApps: async () => [],
    ...accountAppDeps(async () => client),
    viewerHosts: async () => ["cloud.example.com"],
    publicHost: async () => "cloud.example.com",
    forgetDelegation: (id) => forgotten.push(id),
    now: () => now,
    fetch: async (input, init) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (String(input).endsWith("/oauth2/revoke")) {
        revoked.push(body.get("token")!);
        return new Response("", { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id_token: await mintTestUserToken({
            aud: CONNECTORS,
            "cognito:groups": ["starkeep-users"],
            email: "ada@example.com",
          }),
          refresh_token: `cognito-refresh-${body.get("code")}`,
        }),
      );
    },
  };
}

function req(over: Partial<ConnectRequest>): ConnectRequest {
  return {
    method: "GET",
    rawPath: "/connect/job",
    query: {},
    headers: {},
    cookieHeader: undefined,
    body: "",
    ...over,
  };
}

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
    if (/Max-Age=0/.test(c)) delete set[name];
    else set[name] = pair.slice(pair.indexOf("=") + 1);
  }
  return Object.entries(set)
    .map(([n, v]) => `${n}=${v}`)
    .join("; ");
}

const POST = { method: "POST", headers: { "sec-fetch-site": "same-origin" } } as const;

/** Return from the managed login with the cookie `pending`, made by the pages or by hand. */
async function returnWith(
  cookieHeader: string,
  state: string,
  after: Partial<ConnectDeps> = {},
): Promise<{ consent: ConnectResponse; cookies: string }> {
  const consent = await handleConnectRoute(
    req({
      rawPath: "/connect/callback",
      query: { state, code: `c${++codeSeq}` },
      cookieHeader,
    }),
    { ...deps(), ...after },
  );
  return { consent, cookies: jar(consent, cookieHeader) };
}

/** Follow the app's link and sign in; answer the page that asks. */
async function open(query: Record<string, string>, after: Partial<ConnectDeps> = {}) {
  const start = await handleConnectRoute(req({ query }), deps());
  expect(start.statusCode, start.body).toBe(302);
  const state = new URL(start.headers.Location!).searchParams.get("state")!;
  return await returnWith(jar(start), state, after);
}

/** Post the page's form with the member's choices. */
async function click(
  { consent, cookies }: { consent: ConnectResponse; cookies: string },
  form: Record<string, string>,
  headers: Record<string, string> = POST.headers,
): Promise<ConnectResponse> {
  const hidden = Object.fromEntries(
    [...consent.body.matchAll(/type="hidden" name="([a-z]+)" value="([^"]*)"/g)].map((m) => [
      m[1]!,
      m[2]!.replace(/&#x2F;|&#47;/g, "/"),
    ]),
  );
  return await handleConnectRoute(
    req({
      ...POST,
      headers,
      rawPath: "/connect/job/approve",
      cookieHeader: cookies,
      body: new URLSearchParams({ ...hidden, ...form }).toString(),
    }),
    deps(),
  );
}

/** Follow the link, sign in and click; answer the last page. */
async function turnOn(
  query: Record<string, string>,
  form: Record<string, string>,
): Promise<ConnectResponse> {
  return await click(await open(query), form);
}

async function installProbe(jobs: unknown[]) {
  await pg.query(
    `INSERT INTO platform.app_registry (app_id, version, name, web_app, manifest) VALUES ('probe', '1', 'Probe', true, $1)
     ON CONFLICT (app_id) DO UPDATE SET manifest = excluded.manifest`,
    [
      JSON.stringify({
        infraRequirements: {
          compute: { enabled: true, handlers: [{ name: "api", timeoutSeconds: 30 }] },
          jobs,
        },
      }),
    ],
  );
}

const TICK = {
  name: "tick",
  handler: "api",
  mode: "readwrite",
  defaultTime: "06:30",
  description: "Pulls yesterday's workouts.",
};

beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await installUserTokenFixture();
  pg = new PGlite();
  await pg.waitReady;
  client = {
    async query(text, values) {
      const result = await pg.query(text, values as unknown[] | undefined);
      return { rows: result.rows as Record<string, unknown>[] };
    },
    async end() {},
  };
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await installProbe([TICK]);
  now = Date.parse("2026-11-19T12:00:00Z");
  revoked = [];
  forgotten = [];
  codeSeq = 0;
  resetAuthorizationCleanup();
});

describe("the job consent page", () => {
  it("shows the account, the job, its default time and the browser's zone (ACCESS-885)", async () => {
    const { consent: page } = await open({ app: "probe", job: "tick", tz: "America/New_York" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("<dt>Signed in as</dt><dd>ada@example.com</dd>");
    expect(page.body).toContain("Pulls yesterday&#39;s workouts.");
    expect(page.body).toContain("read and change your data in Probe");
    expect(page.body).toContain('name="time" value="06:30"');
    expect(page.body).toContain('<option value="America/New_York" selected>');
    expect(page.headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("falls back to UTC for an unknown zone, and to the app's root for a foreign return path", async () => {
    const { consent: page } = await open({
      app: "probe",
      job: "tick",
      tz: "Nowhere/Land",
      return: "https://evil.example/",
    });
    expect(page.body).toContain('<option value="UTC" selected>');
    expect(page.body).toMatch(/name="return" value="(\/|&#x2F;)apps(\/|&#x2F;)probe(\/|&#x2F;)"/);
  });

  it("answers 404 for a job the app does not offer", async () => {
    const page = await handleConnectRoute(req({ query: { app: "probe", job: "nope" } }), deps());
    expect(page.statusCode).toBe(404);
  });

  it("refuses an approval without the CSRF token or from another origin", async () => {
    const asked = await open({ app: "probe", job: "tick" });
    expect((await click(asked, { when: "manual", csrf: "guess" })).statusCode).toBe(403);
    for (const site of ["cross-site", "same-site"]) {
      const res = await click(asked, { when: "manual" }, { "sec-fetch-site": site });
      expect(res.statusCode, site).toBe(403);
    }
    expect(await findEnrollment(client, ID)).toBeNull();
  });
});

describe("turning a job on", () => {
  it("does nothing on a planted sign-in state alone, and names the account (ACCESS-865)", async () => {
    const pending = {
      kind: "job",
      state: "s",
      verifier: "v".repeat(43),
      app: "probe",
      job: "tick",
      timeOfDay: "03:00",
      timeZone: "UTC",
      returnTo: "/apps/probe/",
    };
    const value = Buffer.from(JSON.stringify(pending)).toString("base64url");
    const { consent } = await returnWith(`__Host-sk_connect=${value}`, "s");
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(consent.body).toContain("<dt>Signed in as</dt><dd>ada@example.com</dd>");
  });

  it("writes the enrollment with the user's time and zone, and links back to the app", async () => {
    const page = await turnOn(
      { app: "probe", job: "tick", tz: "Europe/London", return: "/apps/probe/settings" },
      { when: "time", time: "07:15", tz: "Europe/London" },
    );
    expect(page.statusCode, page.body).toBe(200);
    expect(page.body).toContain('href="https://cloud.example.com/apps/probe/settings"');
    const row = (await findEnrollment(client, ID))!;
    expect(row).toMatchObject({
      user_id: TEST_USER_ID,
      app_id: "probe",
      job: "tick",
      mode: "readwrite",
      time_zone: "Europe/London",
      time_of_day: "07:15",
      next_due_at_ms: nextDueAt("Europe/London", "07:15", now),
      revoked_at_ms: null,
    });
    expect(openRefreshToken(key.refreshKey, ID, row.cognito_refresh_ciphertext)).toBe(
      "cognito-refresh-c1",
    );
    expect(forgotten).toContain(ID);
    expect(revoked).toEqual([]);
  });

  it("turns the job on once for one sign-in", async () => {
    const asked = await open({ app: "probe", job: "tick" });
    expect((await click(asked, { when: "manual" })).statusCode).toBe(200);
    const again = await click(asked, { when: "time", time: "01:00" });
    expect(again.statusCode).toBe(400);
    expect(again.body).toContain("already answered");
    expect(await findEnrollment(client, ID)).toMatchObject({ time_of_day: null });
  });

  it("asks for a time when the member cleared it, and the same page still turns the job on", async () => {
    const asked = await open({ app: "probe", job: "tick" });
    const res = await click(asked, { when: "time", time: "" });
    expect(res.statusCode).toBe(400);
    expect(await findEnrollment(client, ID)).toBeNull();
    expect((await click(asked, { when: "time", time: "02:00" })).statusCode).toBe(200);
  });

  it("refuses an account that lost the app while the page was open", async () => {
    const asked = await open({ app: "probe", job: "tick" });
    await storeOnlyApps(pg, TEST_USER_ID, "photos");
    __resetAccountAppsForTests();
    expect((await click(asked, { when: "manual" })).statusCode).toBe(403);
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c1"]);
  });

  it("stores a manual-only job with no time and no due time", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "manual" });
    expect(await findEnrollment(client, ID)).toMatchObject({
      time_of_day: null,
      next_due_at_ms: null,
    });
  });

  it("turns a stopped job on again with a fresh refresh token, and ends the old one", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "manual" });
    await stopEnrollment(client, ID, "needs-consent", "changed", now);
    await turnOn({ app: "probe", job: "tick" }, { when: "time", time: "05:00", tz: "UTC" });
    const row = (await findEnrollment(client, ID))!;
    expect(row).toMatchObject({ attention: null, time_of_day: "05:00" });
    expect(openRefreshToken(key.refreshKey, ID, row.cognito_refresh_ciphertext)).toBe(
      "cognito-refresh-c2",
    );
    expect(revoked).toEqual(["cognito-refresh-c1"]);
  });

  it("refuses an account that may not use the app, and writes no enrollment (APP-DATA-181)", async () => {
    await storeOnlyApps(pg, TEST_USER_ID, "photos");
    const { consent: page } = await open({ app: "probe", job: "tick" });
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain("This account cannot use Probe on this cloud.");
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c1"]);
  });

  it("leaves a stopped job as it was when its member may not turn it on again", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "time", time: "07:15" });
    await stopEnrollment(client, ID, "no-app-access", "stopped", now);
    const before = await findEnrollment(client, ID);
    await storeOnlyApps(pg, TEST_USER_ID, "photos");
    __resetAccountAppsForTests();
    expect((await open({ app: "probe", job: "tick" })).consent.statusCode).toBe(403);
    expect(await findEnrollment(client, ID)).toEqual(before);
    expect(revoked).toEqual(["cognito-refresh-c2"]);
  });

  it("ends the sign-in on a cloud without a signing key, and writes no enrollment", async () => {
    const { consent: page } = await open(
      { app: "probe", job: "tick" },
      { signingKey: async () => null },
    );
    expect(page.statusCode).toBe(503);
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c1"]);
    expect(page.cookies).toEqual([
      expect.stringMatching(/^__Host-sk_connect=; Path=\/; Max-Age=0;/),
    ]);
  });

  it("refuses a job the app dropped during the sign-in, or while the page was open", async () => {
    const start = await handleConnectRoute(req({ query: { app: "probe", job: "tick" } }), deps());
    const asked = await open({ app: "probe", job: "tick" });
    await installProbe([]);
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const back = await returnWith(jar(start), state);
    for (const page of [back.consent, await click(asked, { when: "manual" })]) {
      expect(page.statusCode).toBe(404);
      expect(page.body).toContain("probe offers no job called tick here.");
    }
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c2", "cognito-refresh-c1"]);
  });

  it("refuses a job that asks for more than the open page said, and turns it on from a new page", async () => {
    await installProbe([{ ...TICK, mode: "read" }]);
    const asked = await open({ app: "probe", job: "tick" });
    expect(asked.consent.body).toContain("Each run may read your data in Probe.");
    await installProbe([TICK]);
    const refused = await click(asked, { when: "manual" });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("The app changed this job while the page was open.");
    expect(await findEnrollment(client, ID)).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c1"]);

    const again = await open({ app: "probe", job: "tick" });
    expect(again.consent.body).toContain("Each run may read and change your data in Probe.");
    expect((await click(again, { when: "manual" })).statusCode).toBe(200);
    expect(await findEnrollment(client, ID)).toMatchObject({ mode: "readwrite" });
  });
});

describe("the connections page's background jobs", () => {
  async function session(): Promise<{ cookies: string; csrf: string; body: string }> {
    const idToken = await mintTestUserToken({
      aud: CONNECTORS,
      "cognito:groups": ["starkeep-users"],
    });
    const page = await handleConnectRoute(
      req({ rawPath: "/connections", cookieHeader: `__Host-sk_connections=${idToken}` }),
      deps(),
    );
    expect(page.statusCode, page.body).toBe(200);
    return {
      cookies: jar(page, `__Host-sk_connections=${idToken}`),
      // A page with nothing to change shows no form, so no token.
      csrf: /name="csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? "",
      body: page.body,
    };
  }

  it("lists the job with its schedule and a reason when it needs the user", async () => {
    await turnOn(
      { app: "probe", job: "tick" },
      { when: "time", time: "07:15", tz: "Europe/London" },
    );
    await stopEnrollment(client, ID, "signed-out", "x", now);
    const { body } = await session();
    expect(body).toContain("Background jobs");
    expect(body).toContain("Every day at 07:15");
    expect(body).toContain("You signed out everywhere");
    expect(body).toContain("Turn it on again");
    expect(body).toContain(`/connections/jobs/${ID}/schedule`);
  });

  it("names the app of a job that stopped because the member may not use it (APP-DATA-180)", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "time", time: "07:15", tz: "UTC" });
    const stopped = noAppAccessMessage("Probe");
    await stopEnrollment(client, ID, "no-app-access", stopped, now);
    const { body } = await session();
    expect(body).toContain("Your account cannot use Probe on this cloud, so the job cannot run.");
    expect(body).toContain("Turn it on again");
  });

  it("explains a job that an earlier version stopped because the member lost common data", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "time", time: "07:15", tz: "UTC" });
    await stopEnrollment(client, ID, "no-library", NO_LIBRARY_MESSAGE, now);
    const { body } = await session();
    expect(body).toContain(
      "Your account has no common data on this cloud, so the job cannot reach your data.",
    );
    expect(body).toContain("Turn it on again");
  });

  // The page is the member's only way to end outside access, and a program
  // must not keep its access because the cloud cannot read another table.
  it("lists each token and job, and ends both, while the cloud cannot check the account's apps", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "manual" });
    await insertDelegation(client, {
      id: "dlg-1",
      user_id: TEST_USER_ID,
      app_id: "probe",
      channel: "app",
      mode: "read",
      client_name: "My script",
      cognito_refresh_ciphertext: sealRefreshToken(key.refreshKey, "dlg-1", "refresh-dlg-1"),
      created_at_ms: now,
      expires_at_ms: now + 86_400_000,
      revoked_at_ms: null,
      last_used_at_ms: null,
      last_write_at_ms: null,
      client_id: null,
      redirect_host: null,
    });
    __resetAccountAppsForTests();
    await pg.exec(`ALTER TABLE platform.accounts RENAME TO accounts_away`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const { cookies, csrf, body } = await session();
    expect(logged).toHaveBeenCalled();
    expect(body).toContain("My script");
    expect(body).not.toContain("No access");
    for (const path of ["/connections/dlg-1/revoke", `/connections/jobs/${ID}/revoke`]) {
      expect(body).toContain(path);
      const ended = await handleConnectRoute(
        req({
          ...POST,
          rawPath: path,
          cookieHeader: cookies,
          body: new URLSearchParams({ csrf }).toString(),
        }),
        deps(),
      );
      expect(ended.statusCode, path).toBe(302);
    }
    logged.mockRestore();
    expect((await findDelegation(client, "dlg-1"))!.revoked_at_ms).toBe(now);
    expect((await findEnrollment(client, ID))!.revoked_at_ms).toBe(now);
    expect(revoked).toEqual(["refresh-dlg-1", "cognito-refresh-c1"]);
  });

  it("re-times a job, and turns it off at the database and at Cognito", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "manual" });
    const { cookies, csrf } = await session();
    const retime = await handleConnectRoute(
      req({
        ...POST,
        rawPath: `/connections/jobs/${ID}/schedule`,
        cookieHeader: cookies,
        body: new URLSearchParams({
          csrf,
          when: "time",
          time: "21:45",
          tz: "Asia/Kolkata",
        }).toString(),
      }),
      deps(),
    );
    expect(retime.statusCode).toBe(302);
    expect(await findEnrollment(client, ID)).toMatchObject({
      time_of_day: "21:45",
      time_zone: "Asia/Kolkata",
      next_due_at_ms: nextDueAt("Asia/Kolkata", "21:45", now),
    });

    const off = await handleConnectRoute(
      req({
        ...POST,
        rawPath: `/connections/jobs/${ID}/revoke`,
        cookieHeader: cookies,
        body: new URLSearchParams({ csrf }).toString(),
      }),
      deps(),
    );
    expect(off.statusCode).toBe(302);
    const row = (await findEnrollment(client, ID))!;
    expect(row.revoked_at_ms).toBe(now);
    expect(row.next_due_at_ms).toBeNull();
    expect(revoked).toEqual(["cognito-refresh-c1"]);
    expect((await session()).body).toContain("No app runs a background job for you.");
  });

  it("refuses a change without the CSRF token, or for another user's job", async () => {
    await turnOn({ app: "probe", job: "tick" }, { when: "manual" });
    const { cookies } = await session();
    const noCsrf = await handleConnectRoute(
      req({ ...POST, rawPath: `/connections/jobs/${ID}/revoke`, cookieHeader: cookies, body: "" }),
      deps(),
    );
    expect(noCsrf.statusCode).toBe(403);

    const other = enrollmentId("someone-else", "probe", "tick");
    await pg.query(`UPDATE delegation.jobs SET id = $1, user_id = 'someone-else' WHERE id = $2`, [
      other,
      ID,
    ]);
    const { cookies: c2 } = await session();
    const csrf = /__Host-sk_connect_csrf=([^;]+)/.exec(c2)![1]!;
    const res = await handleConnectRoute(
      req({
        ...POST,
        rawPath: `/connections/jobs/${other}/revoke`,
        cookieHeader: c2,
        body: new URLSearchParams({ csrf }).toString(),
      }),
      deps(),
    );
    // Past the CSRF and origin checks, the revoke matched no row of this user's.
    expect(res.statusCode).toBe(302);
    expect((await findEnrollment(client, other))!.revoked_at_ms).toBeNull();
    expect(revoked).toEqual([]);
  });
});
