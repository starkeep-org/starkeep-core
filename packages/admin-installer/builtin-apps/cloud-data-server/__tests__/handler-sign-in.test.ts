/**
 * The platform's sign-in pages for cloud apps.
 *
 * These routes exist so that no app's code ever receives a password. What they
 * must get right is narrow: a sign-in returns only to the app that started it,
 * only under that app's own path, only for the browser that started it, and
 * sets cookies only at that app's mount.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { ACCOUNT_APPS_WAIT_MS } from "../src/account-apps.js";
import { DatabaseNotReached } from "../src/database-connection.js";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import {
  handleSignInRoute,
  isReturnPathFor,
  pkceChallenge,
  type SignInRouteDeps,
  type SignInResponse,
} from "../src/sign-in-routes.js";
import { accountAppDeps } from "./account-apps-deps.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import {
  installUserTokenFixture,
  mintTestUserToken,
  TEST_CLIENT_ID,
  TEST_USER_ID,
} from "./user-token.js";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { delegationSigningKeyFromPem } from "../src/delegation-tokens.js";
import { __resetHandoffSweepForTests } from "../src/sign-in-routes.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import { SIGN_IN_PARAMETER, signInPage } from "./sign-in-page.js";
import { behindCloudFront, cookieCases } from "../../../../app-client/__tests__/cookie-cases.js";

const ssmMock = mockClient(SSMClient);
const DOMAIN = "teststack-123.auth.us-east-1.amazoncognito.com";
/** Where a browser signs in. The cloud itself always calls `DOMAIN`. */
const PAGE = signInPage() ?? DOMAIN;
const BASE = "https://d1.cloudfront.net";

const SIGNING_KEY = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
const MAIN = "https://example.com";

let deps: SignInRouteDeps;

/** The handoff table, as rows by id. */
let handoffs: Map<string, Record<string, unknown>>;

/** Just enough of DSQL for the three statements `sign-in-handoffs.ts` sends. */
function handoffDb(): DatabaseClient {
  return {
    async query(text: string, values: unknown[] = []) {
      if (text.startsWith('insert into "platform"."sign_in_handoffs"')) {
        const cols = /\(([^)]*)\) values/
          .exec(text)![1]!
          .split(", ")
          .map((c) => c.replace(/"/g, ""));
        const row = Object.fromEntries(cols.map((c, i) => [c, values[i]]));
        handoffs.set(String(row.id), row);
        return { rows: [] };
      }
      if (text.includes('where "id" = $1')) {
        const row = handoffs.get(String(values[0]));
        handoffs.delete(String(values[0]));
        // `pg` answers bigints as strings.
        return {
          rows: row
            ? [
                {
                  ...row,
                  created_at_ms: String(row.created_at_ms),
                  expires_at_ms: String(row.expires_at_ms),
                },
              ]
            : [],
        };
      }
      if (text.includes('where "expires_at_ms" <= $1')) {
        for (const [id, row] of handoffs) {
          if (Number(row.expires_at_ms) <= Number(values[0])) handoffs.delete(id);
        }
        return { rows: [] };
      }
      throw new Error(`unexpected statement: ${text}`);
    },
    async end() {},
  };
}
let tokenRequests: Array<{ url: string; body: URLSearchParams }>;
let tokenAnswer: () => Response;
/** The account's stored apps, as rows. None limits nobody. */
let accountApps: () => Record<string, unknown>[];

beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_COGNITO_DOMAIN = DOMAIN;
});

beforeEach(async () => {
  tokenRequests = [];
  const idToken = await mintTestUserToken();
  tokenAnswer = () =>
    new Response(
      JSON.stringify({ id_token: idToken, refresh_token: "refresh-1", expires_in: 3600 }),
      { status: 200 },
    );
  handoffs = new Map();
  accountApps = () => [];
  const choices = new FakeDsql()
    .on(ACCOUNT_APPS, ({ values }) => (values[0] === TEST_USER_ID ? accountApps() : []))
    .on(/"app_registry"/, [{ name: "Photos" }]);
  __resetHandoffSweepForTests();
  deps = {
    publicBaseUrl: async () => BASE,
    mainBaseUrl: async () => MAIN,
    ownAddress: async () => null,
    isInstalled: async (appId) => appId === "photos" || appId === "probe",
    admit: accountAppDeps(() => choices.createClient({} as never)).admit,
    signingKey: async () => SIGNING_KEY,
    db: async () => handoffDb(),
    signInHost: async () => signInPage(),
    fetch: (async (url: string, init?: RequestInit) => {
      tokenRequests.push({ url, body: new URLSearchParams(String(init?.body)) });
      return tokenAnswer();
    }) as unknown as typeof fetch,
  };
});

function get(
  rawPath: string,
  query: Record<string, string> = {},
  cookieHeader?: string,
): Promise<SignInResponse> {
  return handleSignInRoute({ method: "GET", rawPath, query, cookieHeader }, deps);
}

/** `name=value` pairs a browser would send back from a response's cookies. */
function jar(res: SignInResponse): string {
  return (res.cookies ?? [])
    .map((c) => c.split(";")[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

async function started(app = "photos", ret = "/apps/photos/") {
  const res = await get("/auth/start", { app, return: ret });
  expect(res.statusCode).toBe(302);
  const location = new URL(res.headers.Location!);
  return { res, location, cookie: jar(res), state: location.searchParams.get("state")! };
}

describe("/auth/start", () => {
  it("sends the browser to the managed login page with PKCE, on the cloud-apps client", async () => {
    const { res, location } = await started();
    expect(location.origin).toBe(`https://${PAGE}`);
    expect(location.pathname).toBe("/oauth2/authorize");
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code",
      client_id: TEST_CLIENT_ID,
      redirect_uri: `${BASE}/auth/callback`,
      scope: "openid email",
      code_challenge_method: "S256",
    });
    const pending = res.cookies!.find((c) => c.startsWith("sk_sign_in="))!;
    expect(pending).toContain("Path=/auth");
    expect(pending).toContain("HttpOnly");
    expect(pending).toContain("Max-Age=600");
  });

  it("refuses an app that is not installed", async () => {
    expect((await get("/auth/start", { app: "nope", return: "/apps/nope/" })).statusCode).toBe(404);
  });

  it("refuses the apps with no browser surface", async () => {
    deps.isInstalled = async () => true;
    for (const app of ["starkeep-drive", "cloud-data-server"]) {
      expect((await get("/auth/start", { app, return: `/apps/${app}/` })).statusCode).toBe(400);
    }
  });

  it("refuses a return path outside the app's mount", async () => {
    for (const ret of [
      "https://evil.example.com/",
      "//evil.example.com/apps/photos/",
      "/apps/probe/",
      "/apps/photos-evil/",
      "/apps/photos/../probe/",
      "/apps/photos/%2e%2e/probe/",
      "/apps/photos/\\evil",
      "/apps/photos//evil.example.com",
    ]) {
      const res = await get("/auth/start", { app: "photos", return: ret });
      expect(res.statusCode, ret).toBe(400);
      expect(res.cookies ?? []).toEqual([]);
    }
  });

  it("answers 503 when the deployment has no sign-in page", async () => {
    delete process.env.STARKEEP_COGNITO_DOMAIN;
    try {
      expect(
        (await get("/auth/start", { app: "photos", return: "/apps/photos/" })).statusCode,
      ).toBe(503);
    } finally {
      process.env.STARKEEP_COGNITO_DOMAIN = DOMAIN;
    }
  });
});

describe("/auth/callback", () => {
  it("exchanges the code with the verifier and sets cookies only at the app's mount", async () => {
    const { location, cookie, state } = await started("photos", "/apps/photos/album/1?x=y");
    const res = await get("/auth/callback", { code: "the-code", state }, cookie);

    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe("/apps/photos/album/1?x=y");
    const [exchange] = tokenRequests;
    expect(exchange!.url).toBe(`https://${DOMAIN}/oauth2/token`);
    expect(exchange!.body.get("grant_type")).toBe("authorization_code");
    expect(exchange!.body.get("code")).toBe("the-code");
    expect(exchange!.body.get("redirect_uri")).toBe(`${BASE}/auth/callback`);
    // The verifier matches the challenge the authorize request carried.
    expect(pkceChallenge(exchange!.body.get("code_verifier")!)).toBe(
      location.searchParams.get("code_challenge"),
    );

    const session = res.cookies!.find((c) => c.startsWith("sk_session="))!;
    const token = res.cookies!.find((c) => c.startsWith("sk_token="))!;
    expect(session).toContain("Path=/apps/photos;");
    expect(session).toContain("refresh-1");
    expect(session).toContain("HttpOnly");
    expect(token).toContain("Path=/apps/photos;");
    // The attempt is spent.
    expect(res.cookies!.find((c) => c.startsWith("sk_sign_in="))).toContain("Max-Age=0");
    // No token reaches the page.
    expect(res.body).toBe("");
  });

  it("refuses a missing or mismatched state, and exchanges nothing", async () => {
    const { cookie } = await started();
    expect((await get("/auth/callback", { code: "c" }, cookie)).statusCode).toBe(400);
    expect((await get("/auth/callback", { code: "c", state: "forged" }, cookie)).statusCode).toBe(
      400,
    );
    // A browser that never started this sign-in holds no cookie at all.
    expect((await get("/auth/callback", { code: "c", state: "x" })).statusCode).toBe(400);
    expect(tokenRequests).toEqual([]);
  });

  it("re-checks the app and return path the cookie names, since the browser can write it", async () => {
    const forged = Buffer.from(
      JSON.stringify({
        state: "s",
        verifier: "v",
        app: "photos",
        return: "https://evil.example.com/",
      }),
    ).toString("base64url");
    const res = await get("/auth/callback", { code: "c", state: "s" }, `sk_sign_in=${forged}`);
    expect(res.statusCode).toBe(400);
    expect(tokenRequests).toEqual([]);
  });

  it("refuses a session from another client, and sets no cookie", async () => {
    const foreign = await mintTestUserToken({ aud: "admin-client" });
    tokenAnswer = () =>
      new Response(JSON.stringify({ id_token: foreign, refresh_token: "r", expires_in: 3600 }));
    const { cookie, state } = await started();
    const res = await get("/auth/callback", { code: "c", state }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.cookies!.some((c) => c.startsWith("sk_session=") && !c.includes("Max-Age=0"))).toBe(
      false,
    );
  });

  it("reports the managed login page's error rather than exchanging", async () => {
    const { cookie, state } = await started();
    const res = await get(
      "/auth/callback",
      { state, error: "access_denied", error_description: "User cancelled" },
      cookie,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("User cancelled");
    expect(tokenRequests).toEqual([]);
  });

  it("reports a refused exchange as a page, not a server error", async () => {
    tokenAnswer = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const { cookie, state } = await started();
    expect((await get("/auth/callback", { code: "c", state }, cookie)).statusCode).toBe(400);
  });
});

// ACCESS-273. The data server repeats the check on every request with the
// session, so the session gives a limited account no data (ACCESS-274).
describe("a sign-in while the cloud cannot check the account's apps", () => {
  const signIn = async () => {
    const { cookie, state } = await started();
    return get("/auth/callback", { code: "c", state }, cookie);
  };
  const expectSignedIn = (res: Awaited<ReturnType<typeof signIn>>) => {
    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe("/apps/photos/");
    expect(res.cookies!.map((c) => c.split("=")[0])).toEqual([
      "sk_sign_in",
      "sk_session",
      "sk_token",
    ]);
    expect(tokenRequests.map((r) => new URL(r.url).pathname)).toEqual(["/oauth2/token"]);
  };
  let logged: MockInstance<typeof console.warn>;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    logged = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("completes when the read fails, and the log names no person", async () => {
    accountApps = () => {
      throw new Error("the database is busy");
    };
    expectSignedIn(await signIn());
    expect(logged.mock.calls).toEqual([
      ["[sign-in] signed in to photos without a check of the account's apps"],
    ]);
  });

  it("completes after a few seconds when the database does not answer", async () => {
    let asked = false;
    deps.admit = accountAppDeps(() => {
      asked = true;
      return new Promise(() => {});
    }).admit;
    const { cookie, state } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = get("/auth/callback", { code: "c", state }, cookie);
      await vi.waitFor(() => expect(asked).toBe(true));
      await vi.advanceTimersByTimeAsync(ACCOUNT_APPS_WAIT_MS);
      expectSignedIn(await pending);
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an account that may not use the app", () => {
  const revoked = () =>
    tokenRequests
      .filter((r) => r.url === `https://${DOMAIN}/oauth2/revoke`)
      .map((r) => [r.body.get("token"), r.body.get("client_id")]);

  it("gets the refusal and no session, and may sign in with another account (ACCESS-264)", async () => {
    accountApps = () => onlyApps("planner");
    const { cookie, state } = await started();
    const res = await get("/auth/callback", { code: "c", state }, cookie);
    expect(res.statusCode).toBe(403);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.body).toContain("<p>This account cannot use Photos on this cloud.</p>");
    // Signing out ends the managed login session. A link to the app alone
    // would sign the same account in again without a question.
    expect(res.body).toContain('<a href="/auth/sign-out?app=photos">Sign out</a>');
    expect(res.cookies!.map((c) => c.split("=")[0])).toEqual(["sk_sign_in"]);
    expect(revoked()).toEqual([["refresh-1", TEST_CLIENT_ID]]);
  });

  describe("without common data", () => {
    /** Sign in with a token of these groups. */
    const signInWith = async (groups: string[]) => {
      const idToken = await mintTestUserToken({ "cognito:groups": groups });
      tokenAnswer = () =>
        Response.json({ id_token: idToken, refresh_token: "refresh-1", expires_in: 900 });
      const { cookie, state } = await started();
      return await get("/auth/callback", { code: "c", state }, cookie);
    };

    const expectRefused = async (groups: string[]) => {
      const res = await signInWith(groups);
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain("<p>This account cannot use Photos on this cloud.</p>");
      expect(res.cookies!.map((c) => c.split("=")[0])).toEqual(["sk_sign_in"]);
      expect(revoked()).toEqual([["refresh-1", TEST_CLIENT_ID]]);
    };
    const expectSignedIn = async (groups: string[]) => {
      const res = await signInWith(groups);
      expect(res.statusCode, res.body).toBe(302);
      expect(res.headers.Location).toBe("/apps/photos/");
      expect(revoked()).toEqual([]);
    };

    it("an admin is refused for an app outside the list (ACCESS-004)", async () => {
      accountApps = () => onlyApps("planner");
      await expectRefused(["starkeep-admins"]);
    });

    it("an admin whom nobody limited is refused", async () => {
      await expectRefused(["starkeep-admins"]);
    });

    it("an admin signs in to a chosen app (ACCESS-004)", async () => {
      accountApps = () => onlyApps("photos");
      await expectSignedIn(["starkeep-admins"]);
    });

    it("a person whom nobody gave an app is refused (ACCESS-007)", async () => {
      await expectRefused([]);
    });

    it("a person signs in to a chosen app (ACCESS-521)", async () => {
      accountApps = () => onlyApps("photos");
      await expectSignedIn([]);
    });
  });

  it("gets the refusal when it may use no app at all", async () => {
    accountApps = () => onlyApps();
    const { cookie, state } = await started();
    const res = await get("/auth/callback", { code: "c", state }, cookie);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain("This account cannot use Photos on this cloud.");
  });

  it("gets the same refusal when Cognito does not answer the revocation", async () => {
    accountApps = () => onlyApps();
    const exchange = deps.fetch!;
    deps.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth2/revoke")) throw new TypeError("fetch failed");
      return exchange(url, init);
    }) as unknown as typeof fetch;
    const { cookie, state } = await started();
    expect((await get("/auth/callback", { code: "c", state }, cookie)).statusCode).toBe(403);
  });
});

describe("/auth/sign-out and /auth/signed-out", () => {
  it("clears the app's cookies and ends the managed login session", async () => {
    const res = await get("/auth/sign-out", { app: "probe" });
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.Location!);
    expect(`${location.origin}${location.pathname}`).toBe(`https://${PAGE}/logout`);
    expect(location.searchParams.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(location.searchParams.get("logout_uri")).toBe(`${BASE}/auth/signed-out`);
    const cleared = res.cookies!.filter((c) => c.includes("Path=/apps/probe;"));
    expect(cleared).toHaveLength(2);
    expect(cleared.every((c) => c.includes("Max-Age=0"))).toBe(true);

    const back = await get("/auth/signed-out", {}, jar(res));
    expect(back.statusCode).toBe(302);
    expect(back.headers.Location).toBe("/apps/probe/");
  });

  it("says signed out when it does not know which app to return to", async () => {
    const res = await get("/auth/signed-out");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("signed out");
  });
});

describe("on an app's own address", () => {
  const PHOTOS = { appId: "photos", host: "photos.example.com" };

  /** Run `fn` with requests arriving on `own`, as the edge marks them. */
  function on<T>(own: Awaited<ReturnType<SignInRouteDeps["ownAddress"]>>, fn: () => Promise<T>) {
    const before = deps.ownAddress;
    deps.ownAddress = async () => own;
    return fn().finally(() => {
      deps.ownAddress = before;
    });
  }

  /** `/auth/start` on the app's host, then the managed login page's return to the main host. */
  async function signInToCallback(ret = "/apps/photos/album/1") {
    const start = await on(PHOTOS, () => get("/auth/start", { app: "photos", return: ret }));
    expect(start.statusCode).toBe(302);
    const authorize = new URL(start.headers.Location!);
    const state = authorize.searchParams.get("state")!;
    const callback = await get("/auth/callback", { code: "the-code", state });
    return { start, authorize, state, callback, nonceCookie: jar(start) };
  }

  it("starts on the app's host with the main host's callback, a sealed state and a __Host- nonce", async () => {
    const { start, authorize, state } = await signInToCallback();
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${MAIN}/auth/callback`);
    // The state carries the verifier sealed, so nothing in it reads in the clear.
    expect(state.startsWith("o1.")).toBe(true);
    expect(state).not.toContain("photos");
    const nonce = start.cookies!.find((c) => c.startsWith("__Host-sk_sign_in="))!;
    expect(nonce).toContain("Path=/;");
    expect(nonce).toContain("Secure");
    expect(nonce).toContain("HttpOnly");
    expect(start.cookies!.some((c) => c.startsWith("sk_sign_in="))).toBe(false);
  });

  it("refuses to start a sign-in for another app on this app's host", async () => {
    const res = await on(PHOTOS, () =>
      get("/auth/start", { app: "probe", return: "/apps/probe/" }),
    );
    expect(res.statusCode).toBe(400);
    // Beside the deletions for the sign-in page, which name a domain (ACCESS-860).
    expect((res.cookies ?? []).filter((c) => !c.includes("; Domain="))).toEqual([]);
  });

  it("answers 503 on a host the broker cannot place", async () => {
    const res = await on("unknown", () =>
      get("/auth/start", { app: "photos", return: "/apps/photos/" }),
    );
    expect(res.statusCode).toBe(503);
  });

  it("exchanges the code on the main host with the sealed verifier and hands off to the app's host", async () => {
    const { authorize, callback } = await signInToCallback();
    expect(callback.statusCode).toBe(302);
    const complete = new URL(callback.headers.Location!);
    expect(complete.origin).toBe("https://photos.example.com");
    expect(complete.pathname).toBe("/auth/complete");
    expect(callback.headers["Referrer-Policy"]).toBe("no-referrer");
    // The main host sets no session cookie of its own.
    expect(callback.cookies ?? []).toEqual([]);
    const [exchange] = tokenRequests;
    expect(exchange!.body.get("redirect_uri")).toBe(`${MAIN}/auth/callback`);
    expect(pkceChallenge(exchange!.body.get("code_verifier")!)).toBe(
      authorize.searchParams.get("code_challenge"),
    );
    // The row holds the code's hash and a sealed session, never the code or a token.
    const [row] = [...handoffs.values()];
    const code = complete.searchParams.get("code")!;
    expect(row!.id).not.toBe(code);
    expect(String(row!.payload_ciphertext)).not.toContain("refresh-1");
  });

  it("hands the session off while the cloud cannot check the account's apps", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    accountApps = () => {
      throw new Error("the database is busy");
    };
    const { callback } = await signInToCallback();
    vi.restoreAllMocks();
    expect(callback.statusCode).toBe(302);
    expect(handoffs.size).toBe(1);
  });

  it("refuses an account that may not use the app, and hands off nothing (ACCESS-264)", async () => {
    accountApps = () => onlyApps("planner");
    const { callback } = await signInToCallback();
    expect(callback.statusCode).toBe(403);
    expect(callback.body).toContain("This account cannot use Photos on this cloud.");
    expect(callback.body).toContain(
      '<a href="https://photos.example.com/auth/sign-out?app=photos">Sign out</a>',
    );
    expect(callback.cookies ?? []).toEqual([]);
    expect(handoffs.size).toBe(0);
    expect(tokenRequests.map((r) => new URL(r.url).pathname)).toEqual([
      "/oauth2/token",
      "/oauth2/revoke",
    ]);
  });

  it("refuses a state that does not open, and exchanges nothing", async () => {
    const { state } = await signInToCallback();
    tokenRequests = [];
    const tampered = `${state.slice(0, -2)}${state.endsWith("A") ? "B" : "A"}A`;
    expect((await get("/auth/callback", { code: "c", state: tampered })).statusCode).toBe(400);
    const other = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
    deps.signingKey = async () => other;
    expect((await get("/auth/callback", { code: "c", state })).statusCode).toBe(400);
    expect(tokenRequests).toEqual([]);
  });

  it("asks for a new sign-in, not a repeat, when no database connection opens after the code is spent (ACCESS-520)", async () => {
    deps.db = async () => {
      throw new DatabaseNotReached(new Error("connect ETIMEDOUT"));
    };
    const { callback } = await signInToCallback();
    expect(tokenRequests).toHaveLength(1);
    expect(callback.statusCode).toBe(500);
    expect(callback.headers).not.toHaveProperty("Retry-After");
    expect(callback.body).toContain("The cloud isn&#39;t answering. Start the sign-in again.");
    expect(callback.body).toContain('href="https://photos.example.com/apps/photos/"');
  });

  it("refuses an expired state (ACCESS-250)", async () => {
    const t0 = Date.now();
    deps.now = () => t0;
    const start = await on(PHOTOS, () =>
      get("/auth/start", { app: "photos", return: "/apps/photos/" }),
    );
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    deps.now = () => t0 + 601_000;
    const res = await get("/auth/callback", { code: "c", state });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("expired");
    expect(res.body).toContain("Start it again.");
    expect(tokenRequests).toEqual([]);
  });

  it("completes on the app's host with __Host- cookies at Path=/, and returns to the app", async () => {
    const { callback, nonceCookie } = await signInToCallback();
    const code = new URL(callback.headers.Location!).searchParams.get("code")!;
    const res = await on(PHOTOS, () => get("/auth/complete", { code }, nonceCookie));
    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe("/apps/photos/album/1");
    const session = res.cookies!.find((c) => c.startsWith("__Host-sk_session="))!;
    const token = res.cookies!.find((c) => c.startsWith("__Host-sk_token="))!;
    expect(session).toContain("refresh-1");
    expect(session).toContain("Path=/;");
    expect(token).toContain("Path=/;");
    expect(res.cookies!.find((c) => c.startsWith("__Host-sk_sign_in="))).toContain("Max-Age=0");
    expect(handoffs.size).toBe(0);
  });

  it("finds the browser's own nonce by the shared table of headers", async () => {
    const [name] = (await signInToCallback()).nonceCookie.split("=");
    expect(name).toBe("__Host-sk_sign_in");
    for (const { label } of cookieCases(name!, "").filter((c) => !c.edgeOnly)) {
      const { callback, nonceCookie } = await signInToCallback();
      const nonce = nonceCookie.slice(name!.length + 1);
      const { header, reads } = cookieCases(name!, nonce).find((c) => c.label === label)!;
      const code = new URL(callback.headers.Location!).searchParams.get("code")!;
      const arrived = behindCloudFront(header);
      const res = await on(PHOTOS, () => get("/auth/complete", { code }, arrived));
      expect(res.statusCode, label).toBe(reads?.includes(nonce) ? 302 : 400);
    }
  });

  it("works once: a second use of the code signs nothing in", async () => {
    const { callback, nonceCookie } = await signInToCallback();
    const code = new URL(callback.headers.Location!).searchParams.get("code")!;
    await on(PHOTOS, () => get("/auth/complete", { code }, nonceCookie));
    const again = await on(PHOTOS, () => get("/auth/complete", { code }, nonceCookie));
    expect(again.statusCode).toBe(400);
    expect(
      again.cookies!.some((c) => c.startsWith("__Host-sk_session=") && !c.includes("Max-Age=0")),
    ).toBe(false);
  });

  it("refuses a code from another browser's sign-in, and spends it (ACCESS-249)", async () => {
    // Another person's sign-in produced this code; this browser started its own.
    const theirs = await signInToCallback();
    const code = new URL(theirs.callback.headers.Location!).searchParams.get("code")!;
    const mine = await on(PHOTOS, () =>
      get("/auth/start", { app: "photos", return: "/apps/photos/" }),
    );
    const res = await on(PHOTOS, () => get("/auth/complete", { code }, jar(mine)));
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("does not match the one this browser started");
    expect(
      res.cookies!.some((c) => c.startsWith("__Host-sk_session=") && !c.includes("Max-Age=0")),
    ).toBe(false);
    // Nor does it work without the nonce cookie at all, or afterwards.
    const none = await on(PHOTOS, () => get("/auth/complete", { code }));
    expect(none.statusCode).toBe(400);
    expect(handoffs.size).toBe(0);
  });

  it("refuses a code on another app's host (ACCESS-249)", async () => {
    const { callback, nonceCookie } = await signInToCallback();
    const code = new URL(callback.headers.Location!).searchParams.get("code")!;
    const res = await on({ appId: "probe", host: "probe.example.com" }, () =>
      get("/auth/complete", { code }, nonceCookie),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("does not match the one this browser started");
    expect(
      res.cookies!.some((c) => c.startsWith("__Host-sk_session=") && !c.includes("Max-Age=0")),
    ).toBe(false);
    expect(handoffs.size).toBe(0);
  });

  it("refuses /auth/complete on a main address", async () => {
    const { callback, nonceCookie } = await signInToCallback();
    const code = new URL(callback.headers.Location!).searchParams.get("code")!;
    expect((await get("/auth/complete", { code }, nonceCookie)).statusCode).toBe(400);
  });

  it("refuses a code after its 60 seconds (ACCESS-250)", async () => {
    const t0 = Date.now();
    deps.now = () => t0;
    const { callback, nonceCookie } = await signInToCallback();
    const code = new URL(callback.headers.Location!).searchParams.get("code")!;
    deps.now = () => t0 + 61_000;
    const res = await on(PHOTOS, () => get("/auth/complete", { code }, nonceCookie));
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("expired");
    expect(res.body).toContain("Start it again.");
    expect(
      res.cookies!.some((c) => c.startsWith("__Host-sk_session=") && !c.includes("Max-Age=0")),
    ).toBe(false);
  });

  it("sweeps handoffs that nobody completed", async () => {
    const t0 = Date.now();
    deps.now = () => t0;
    await signInToCallback();
    expect(handoffs.size).toBe(1);
    deps.now = () => t0 + 120_000;
    await signInToCallback();
    expect(handoffs.size).toBe(1);
  });

  it("signs out through the main host and comes back to the app's host", async () => {
    const res = await on(PHOTOS, () => get("/auth/sign-out", { app: "photos" }));
    expect(res.statusCode).toBe(302);
    const hop = new URL(res.headers.Location!);
    expect(`${hop.origin}${hop.pathname}`).toBe(`${MAIN}/auth/sign-out`);
    const cleared = res.cookies!.filter(
      (c) => c.startsWith("__Host-sk_session=") || c.startsWith("__Host-sk_token="),
    );
    expect(cleared).toHaveLength(2);
    expect(cleared.every((c) => c.includes("Max-Age=0") && c.includes("Path=/;"))).toBe(true);

    const main = await get("/auth/sign-out", Object.fromEntries(hop.searchParams));
    const logout = new URL(main.headers.Location!);
    expect(`${logout.origin}${logout.pathname}`).toBe(`https://${PAGE}/logout`);
    expect(logout.searchParams.get("logout_uri")).toBe(`${BASE}/auth/signed-out`);

    const back = await get("/auth/signed-out", {}, jar(main));
    expect(back.statusCode).toBe(302);
    expect(back.headers.Location).toBe("https://photos.example.com/apps/photos/");
  });

  it("refuses a sign-out return it did not seal", async () => {
    const res = await get("/auth/sign-out", { return: "o1.forged" });
    expect(res.statusCode).toBe(400);
    const back = await get("/auth/signed-out", {}, "sk_sign_out=o1.forged");
    expect(back.statusCode).toBe(200);
    expect(back.headers.Location).toBeUndefined();
  });

  it("refuses to sign out another app from this app's host", async () => {
    const res = await on(PHOTOS, () => get("/auth/sign-out", { app: "probe" }));
    expect(res.statusCode).toBe(400);
  });
});

describe("isReturnPathFor", () => {
  it("accepts the mount itself and paths beneath it", () => {
    expect(isReturnPathFor("photos", "/apps/photos")).toBe(true);
    expect(isReturnPathFor("photos", "/apps/photos/")).toBe(true);
    expect(isReturnPathFor("photos", "/apps/photos?x=1")).toBe(true);
    expect(isReturnPathFor("photos", "/apps/photos/a/b?c=d#e")).toBe(true);
  });
});

describe("through the broker's handler", () => {
  const context: LambdaContext = {
    invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
  };

  beforeAll(() => {
    process.env.STACK_PREFIX = "teststack";
    process.env.CLOUDFRONT_SIGNING_PARAM = "/teststack/app-creds/cloudfront-signing";
    process.env.HMAC_CACHE_TTL_MS = "0";
    process.env.STARKEEP_ORIGIN_SECRET = "o".repeat(40);
    if (signInPage()) process.env.SIGN_IN_ADDRESS_PARAM = SIGN_IN_PARAMETER;
  });

  beforeEach(() => {
    ssmMock.reset();
    ssmMock
      .on(GetParameterCommand)
      .rejects(new ParameterNotFound({ message: "not found", $metadata: {} }));
    if (signInPage()) {
      ssmMock.on(GetParameterCommand, { Name: SIGN_IN_PARAMETER }).resolves({
        Parameter: { Value: JSON.stringify({ signInHost: signInPage() }) },
      });
    }
    ssmMock
      .on(GetParameterCommand, { Name: "/teststack/app-creds/photos" })
      .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret: "s" }) } });
    ssmMock.on(GetParameterCommand, { Name: process.env.CLOUDFRONT_SIGNING_PARAM }).resolves({
      Parameter: {
        Value: JSON.stringify({ keyPairId: "K", domain: "d1.cloudfront.net", privateKey: "P" }),
      },
    });
  });

  it("answers /auth/start before any app path is parsed, with the distribution's callback", async () => {
    const { handler } = await import("../src/api-handler.js");
    const event: APIGatewayEvent = {
      rawPath: "/auth/start",
      requestContext: { http: { method: "GET" } },
      queryStringParameters: { app: "photos", return: "/apps/photos/" },
    };
    const res = (await handler(event, context)) as SignInResponse;
    expect(res.statusCode).toBe(302);
    expect(new URL(res.headers.Location!).host).toBe(PAGE);
    expect(new URL(res.headers.Location!).searchParams.get("redirect_uri")).toBe(
      "https://d1.cloudfront.net/auth/callback",
    );
  });

  it("decrypts no secret of the app to learn whether it is installed", async () => {
    const { handler } = await import("../src/api-handler.js");
    const start = (app: string) =>
      handler(
        {
          rawPath: "/auth/start",
          requestContext: { http: { method: "GET" } },
          queryStringParameters: { app, return: `/apps/${app}/` },
        },
        context,
      );
    expect((await start("photos")).statusCode).toBe(302);
    expect((await start("ghost")).statusCode).toBe(404);
    const reads = ssmMock.commandCalls(GetParameterCommand).map((call) => call.args[0].input);
    const ofApps = reads.filter((read) => /app-creds\/(photos|ghost)$/.test(read.Name ?? ""));
    expect(ofApps).toHaveLength(2);
    expect(ofApps.filter((read) => read.WithDecryption)).toEqual([]);
  });

  it("reads the callback's cookie from the v2 payload's cookies array", async () => {
    const { handler } = await import("../src/api-handler.js");
    const start = (await handler(
      {
        rawPath: "/auth/start",
        requestContext: { http: { method: "GET" } },
        queryStringParameters: { app: "photos", return: "/apps/photos/" },
      },
      context,
    )) as SignInResponse;
    const state = new URL(start.headers.Location!).searchParams.get("state")!;
    const res = (await handler(
      {
        rawPath: "/auth/callback",
        requestContext: { http: { method: "GET" } },
        queryStringParameters: { state, error: "access_denied" },
        cookies: [jar(start)],
      },
      context,
    )) as SignInResponse;
    // Past the state check: the cookie was found and matched.
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("access_denied");
  });

  describe("on a deployment with a custom domain", () => {
    // The signing config names the canonical host and every host the
    // distribution answers on. A sign-in must finish on the host it began on,
    // because its pending cookie is host-only.
    beforeEach(() => {
      ssmMock.on(GetParameterCommand, { Name: process.env.CLOUDFRONT_SIGNING_PARAM }).resolves({
        Parameter: {
          Value: JSON.stringify({
            keyPairId: "K",
            domain: "photos.example.com",
            hosts: ["photos.example.com", "d1.cloudfront.net"],
            privateKey: "P",
          }),
        },
      });
    });

    async function redirectUriFor(headers: Record<string, string>): Promise<string | null> {
      const { handler } = await import("../src/api-handler.js");
      const res = (await handler(
        {
          rawPath: "/auth/start",
          requestContext: { http: { method: "GET" } },
          queryStringParameters: { app: "photos", return: "/apps/photos/" },
          headers,
        },
        context,
      )) as SignInResponse;
      return new URL(res.headers.Location!).searchParams.get("redirect_uri");
    }

    it("returns a sign-in begun on the CloudFront name to the CloudFront name", async () => {
      expect(await redirectUriFor({ "x-starkeep-viewer-host": "d1.cloudfront.net" })).toBe(
        "https://d1.cloudfront.net/auth/callback",
      );
    });

    it("returns a sign-in begun on the custom domain to the custom domain", async () => {
      expect(await redirectUriFor({ "x-starkeep-viewer-host": "Photos.Example.com" })).toBe(
        "https://photos.example.com/auth/callback",
      );
    });

    it("ignores a host the deployment does not answer on", async () => {
      expect(await redirectUriFor({ "x-starkeep-viewer-host": "evil.example.com" })).toBe(
        "https://photos.example.com/auth/callback",
      );
    });

    it("uses the canonical host for a request that skipped CloudFront", async () => {
      expect(await redirectUriFor({})).toBe("https://photos.example.com/auth/callback");
    });

    it("sends a sign-in on an own address to the canonical host's callback", async () => {
      const { __setDelegationSigningKeyForTests } = await import("../src/api-handler.js");
      __setDelegationSigningKeyForTests(SIGNING_KEY);
      expect(
        await redirectUriFor({
          "x-starkeep-origin": process.env.STARKEEP_ORIGIN_SECRET!,
          "x-starkeep-viewer-host": "photos.photos.example.com",
          "x-starkeep-host-mode": "own",
        }),
      ).toBe("https://photos.example.com/auth/callback");
    });
  });
});

describe("ownAddressOfRequest", () => {
  const cfg = { domain: "example.com" };
  const SECRET = "o".repeat(40);
  /** What CloudFront adds to every request it forwards. */
  const viaEdge = { "x-starkeep-origin": SECRET };

  beforeAll(() => {
    process.env.STARKEEP_ORIGIN_SECRET = SECRET;
  });

  it("is null for a request that skipped CloudFront, whatever its own mark", async () => {
    const { ownAddressOfRequest } = await import("../src/api-handler.js");
    const own = { "x-starkeep-viewer-host": "photos.example.com", "x-starkeep-host-mode": "own" };
    expect(ownAddressOfRequest(own, cfg)).toBeNull();
    expect(ownAddressOfRequest({ ...own, "x-starkeep-origin": "w".repeat(40) }, cfg)).toBeNull();
  });

  it("is null without the edge's own mark, whatever the host", async () => {
    const { ownAddressOfRequest } = await import("../src/api-handler.js");
    expect(ownAddressOfRequest({ "x-starkeep-viewer-host": "photos.example.com" }, cfg)).toBeNull();
    expect(
      ownAddressOfRequest(
        { "x-starkeep-viewer-host": "photos.example.com", "x-starkeep-host-mode": "shared" },
        cfg,
      ),
    ).toBeNull();
  });

  it("reads the app from a one-label subdomain of the custom domain", async () => {
    const { ownAddressOfRequest } = await import("../src/api-handler.js");
    expect(
      ownAddressOfRequest(
        {
          ...viaEdge,
          "x-starkeep-viewer-host": "Photos.Example.com",
          "x-starkeep-host-mode": "own",
        },
        cfg,
      ),
    ).toEqual({ appId: "photos", host: "photos.example.com" });
  });

  it("is unknown for a host the domain does not explain", async () => {
    const { ownAddressOfRequest } = await import("../src/api-handler.js");
    for (const host of [
      "photos.other.com",
      "a.b.example.com",
      "example.com",
      "-x.example.com",
      "",
    ]) {
      expect(
        ownAddressOfRequest(
          { ...viaEdge, "x-starkeep-viewer-host": host, "x-starkeep-host-mode": "own" },
          cfg,
        ),
        host,
      ).toBe("unknown");
    }
  });
});
