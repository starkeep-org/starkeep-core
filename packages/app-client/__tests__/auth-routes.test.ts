/**
 * The session endpoints an app mounts. They re-mint and clear the cookies the
 * platform's sign-in page set, and never see a password, so what they set —
 * and, on the failure paths, what they deliberately do not set — is the
 * contract.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSessionRoutes } from "../src/auth/routes.js";
import { SESSION_COOKIE, TOKEN_COOKIE } from "../src/auth/session.js";
import { clearJwksCache } from "../src/auth/verify.js";
import type { MinimalRequest } from "../src/data-proxy.js";
import { makeKey, signJwt, type TestKey } from "./auth-jwt.js";

const REGION = "us-east-2";
const POOL = "us-east-2_TESTPOOL";
const CLIENT = "client-abc";
const ORIGIN = "https://cdn.example.com";

let key: TestKey;
let idToken: string;
let cognitoCalls: { target: string; body: Record<string, unknown> }[];
const saved = { ...process.env };
const routes = createSessionRoutes({ appId: "notes" });

function idClaims(over: Record<string, unknown> = {}) {
  return {
    iss: `https://cognito-idp.${REGION}.amazonaws.com/${POOL}`,
    aud: CLIENT,
    token_use: "id",
    sub: "user-1",
    email: "a@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...over,
  };
}

function req(
  opts: {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string | null;
    url?: string;
    viewerHost?: string;
    hostMode?: string;
  } = {},
): MinimalRequest {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
  if (opts.viewerHost) headers["x-starkeep-viewer-host"] = opts.viewerHost;
  if (opts.hostMode) headers["x-starkeep-host-mode"] = opts.hostMode;
  return {
    method: opts.method ?? "POST",
    url: opts.url ?? `${ORIGIN}/apps/notes/api/session/refresh`,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    text: async () => (opts.body === undefined ? "" : JSON.stringify(opts.body)),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

const ctx = (...action: string[]) => ({ params: Promise.resolve({ action }) });

/** Cognito answers with `next`; every JWKS request answers with the test key. */
function stubCognito(next: (target: string, body: Record<string, unknown>) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
      }
      const target = String((init?.headers as Record<string, string>)["X-Amz-Target"]);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      cognitoCalls.push({ target, body });
      return next(target, body);
    }),
  );
}

function cookiesOf(res: Response): string[] {
  return res.headers.getSetCookie();
}

beforeEach(async () => {
  key ??= await makeKey("kid-1");
  idToken = await signJwt(key, idClaims());
  clearJwksCache();
  cognitoCalls = [];
  process.env.AWS_REGION = REGION;
  process.env.STARKEEP_USER_POOL_ID = POOL;
  process.env.STARKEEP_USER_POOL_CLIENT_ID = CLIENT;
  stubCognito(
    () =>
      new Response(
        JSON.stringify({
          AuthenticationResult: {
            IdToken: idToken,
            AccessToken: "access",
            RefreshToken: "refresh-abc",
            ExpiresIn: 3600,
          },
        }),
        { status: 200 },
      ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe("password sign-in", () => {
  // App code never receives a password: the managed login page takes it, and
  // the platform's /auth/callback sets the cookies. A route that took one
  // would hand an untrusted app every user's password.
  it("is not offered, and nothing reaches Cognito", async () => {
    for (const action of ["sign-in", "new-password"]) {
      const res = await routes.POST(
        req({ body: { email: "a@example.com", password: "pw" } }),
        ctx(action),
      );
      expect(res.status).toBe(404);
      expect(cookiesOf(res)).toEqual([]);
    }
    expect(cognitoCalls).toEqual([]);
  });
});

describe("cross-origin", () => {
  it("refuses a state-changing request from a foreign origin", async () => {
    const res = await routes.POST(
      req({ cookie: `${SESSION_COOKIE}=refresh-abc`, origin: "https://evil.example.com" }),
      ctx("refresh"),
    );
    expect(res.status).toBe(403);
    expect(cognitoCalls).toEqual([]);
  });

  it("allows a request with no Origin at all — curl and the e2e suite send none", async () => {
    const res = await routes.POST(
      req({ cookie: `${SESSION_COOKIE}=refresh-abc`, origin: null }),
      ctx("refresh"),
    );
    expect(res.status).toBe(200);
  });

  it("allows the deployment's own browser-facing origin, which is not the request's", async () => {
    // The case a live browser found and no unit test could: behind CloudFront,
    // `Origin` is the distribution the person is on while `req.url` is the
    // origin server the gateway forwarded to. Comparing only those two refuses
    // every real browser request while letting every Origin-less caller through.
    const saved = process.env.STARKEEP_API_GATEWAY_URL;
    process.env.STARKEEP_API_GATEWAY_URL = "https://cdn.example.net";
    try {
      const res = await routes.POST(
        req({ cookie: `${SESSION_COOKIE}=refresh-abc`, origin: "https://cdn.example.net" }),
        ctx("refresh"),
      );
      expect(res.status).toBe(200);
    } finally {
      if (saved === undefined) delete process.env.STARKEEP_API_GATEWAY_URL;
      else process.env.STARKEEP_API_GATEWAY_URL = saved;
    }
  });

  it("still refuses a foreign origin when a public base is configured", async () => {
    const saved = process.env.STARKEEP_API_GATEWAY_URL;
    process.env.STARKEEP_API_GATEWAY_URL = "https://cdn.example.net";
    try {
      const res = await routes.POST(
        req({ cookie: `${SESSION_COOKIE}=refresh-abc`, origin: "https://evil.example.com" }),
        ctx("refresh"),
      );
      expect(res.status).toBe(403);
      expect(cognitoCalls).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.STARKEEP_API_GATEWAY_URL;
      else process.env.STARKEEP_API_GATEWAY_URL = saved;
    }
  });

  it("grants no exemption when the configured public base is malformed", async () => {
    const saved = process.env.STARKEEP_API_GATEWAY_URL;
    process.env.STARKEEP_API_GATEWAY_URL = "not a url";
    try {
      const res = await routes.POST(
        req({ cookie: `${SESSION_COOKIE}=refresh-abc`, origin: "https://evil.example.com" }),
        ctx("refresh"),
      );
      expect(res.status).toBe(403);
    } finally {
      if (saved === undefined) delete process.env.STARKEEP_API_GATEWAY_URL;
      else process.env.STARKEEP_API_GATEWAY_URL = saved;
    }
  });
});

describe("cross-origin with a custom domain", () => {
  // Behind CloudFront the Lambda sees the gateway URL, the baked base names the
  // cloudfront.net host, and the browser may be on either that host or the
  // custom domain. The distribution's function names the viewer's host.
  const GATEWAY = "https://abc123.execute-api.us-east-2.amazonaws.com/apps/notes/api/session";
  const BAKED = "https://d1.cloudfront.net";
  const CUSTOM = "https://photos.example.com";

  beforeEach(() => {
    process.env.STARKEEP_API_GATEWAY_URL = BAKED;
  });

  function post(action: string, origin: string | null, viewerHost?: string) {
    return routes.POST(
      req({
        cookie: `${SESSION_COOKIE}=refresh-abc`,
        origin,
        url: `${GATEWAY}/${action}`,
        viewerHost,
      }),
      ctx(action),
    );
  }

  for (const action of ["refresh", "sign-out"]) {
    describe(action, () => {
      it("allows a request from the custom host when the viewer-host header names it", async () => {
        expect((await post(action, CUSTOM, "photos.example.com")).status).toBe(200);
      });

      it("compares the header without regard to case, as the viewer typed the host", async () => {
        expect((await post(action, CUSTOM, "Photos.Example.COM")).status).toBe(200);
      });

      it("refuses an Origin that differs from the header's host", async () => {
        expect((await post(action, CUSTOM, "other.example.com")).status).toBe(403);
      });

      it("refuses an Origin naming neither host while the header is present", async () => {
        expect((await post(action, "https://evil.example.com", "photos.example.com")).status).toBe(
          403,
        );
      });

      it("still allows the baked base when the header names the other host", async () => {
        expect((await post(action, BAKED, "photos.example.com")).status).toBe(200);
      });

      it("falls back to the baked base for a request with no header", async () => {
        expect((await post(action, BAKED)).status).toBe(200);
        expect((await post(action, CUSTOM)).status).toBe(403);
      });
    });
  }

  it("leaves GET requests unchecked", async () => {
    const res = await routes.GET(
      req({
        method: "GET",
        cookie: `${TOKEN_COOKIE}=${idToken}`,
        origin: "https://evil.example.com",
        url: GATEWAY,
        viewerHost: "photos.example.com",
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true, email: "a@example.com", userId: "user-1" });
  });
});

describe("POST refresh", () => {
  it("issues a fresh token cookie from sk_session alone", async () => {
    const res = await routes.POST(req({ cookie: `${SESSION_COOKIE}=refresh-abc` }), ctx("refresh"));
    expect(res.status).toBe(200);
    const cookies = cookiesOf(res);
    expect(cookies).toHaveLength(1);
    expect(cookies[0].startsWith(`${TOKEN_COOKIE}=`)).toBe(true);
  });

  it("clears both cookies when the refresh token is spent", async () => {
    stubCognito(
      () => new Response(JSON.stringify({ __type: "NotAuthorizedException" }), { status: 400 }),
    );
    const res = await routes.POST(req({ cookie: `${SESSION_COOKIE}=spent` }), ctx("refresh"));
    expect(res.status).toBe(401);
    expect(cookiesOf(res).every((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("401s with no session cookie", async () => {
    expect((await routes.POST(req(), ctx("refresh"))).status).toBe(401);
  });
});

describe("POST sign-out", () => {
  it("clears both cookies, and names the platform's sign-out page", async () => {
    const res = await routes.POST(req({ cookie: `${SESSION_COOKIE}=x` }), ctx("sign-out"));
    expect(res.status).toBe(200);
    // The page visits it next, which ends the managed login session too.
    expect(await res.json()).toEqual({ signedIn: false, signOutUrl: "/auth/sign-out?app=notes" });
    expect(cookiesOf(res)).toHaveLength(2);
    expect(cookiesOf(res).every((c) => c.includes("Max-Age=0"))).toBe(true);
  });
});

describe("POST sign-out for one member", () => {
  const signOut = (userId: string) =>
    routes.POST(req({ cookie: `${TOKEN_COOKIE}=${idToken}`, body: { userId } }), ctx("sign-out"));

  it("clears the cookies of this member's session", async () => {
    const res = await signOut("user-1");
    expect(res.status).toBe(200);
    expect(cookiesOf(res).every((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("leaves the session of another member, who signed in meanwhile (ACCESS-1246)", async () => {
    const res = await signOut("user-2");
    expect(res.status).toBe(409);
    expect(cookiesOf(res)).toEqual([]);
  });
});

describe("GET probe", () => {
  it("reports a signed-in caller", async () => {
    const res = await routes.GET(
      req({ method: "GET", cookie: `${TOKEN_COOKIE}=${idToken}` }),
      ctx(),
    );
    expect(await res.json()).toEqual({ signedIn: true, email: "a@example.com", userId: "user-1" });
  });

  it("reports a signed-out caller without erroring", async () => {
    const res = await routes.GET(req({ method: "GET" }), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: false });
  });
});

describe("GET token", () => {
  it("hands out the id token for the one call a cookie cannot serve", async () => {
    const res = await routes.GET(
      req({ method: "GET", cookie: `${TOKEN_COOKIE}=${idToken}` }),
      ctx("token"),
    );
    const body = (await res.json()) as { accessToken: string; expiresIn: number };
    expect(body.accessToken).toBe(idToken);
    expect(body.expiresIn).toBeGreaterThan(0);
  });

  it("401s an anonymous caller rather than minting anything", async () => {
    expect((await routes.GET(req({ method: "GET" }), ctx("token"))).status).toBe(401);
  });
});

/** Each way in which the pool gives no word about the session. */
const SILENT: [string, () => Response][] = [
  [
    "cannot be reached",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
  ["fails", () => Response.json({ __type: "InternalErrorException" }, { status: 500 })],
  [
    "has too many requests",
    () => Response.json({ __type: "TooManyRequestsException" }, { status: 400 }),
  ],
];

describe.each(SILENT)("while the user pool %s (ACCESS-1248)", (_, answer) => {
  const cookie = `${SESSION_COOKIE}=refresh-abc`;
  beforeEach(() => stubCognito(answer));

  it("no route says that the session ended, or clears a cookie", async () => {
    const answers = [
      await routes.GET(req({ method: "GET", cookie }), ctx()),
      await routes.GET(req({ method: "GET", cookie }), ctx("token")),
      await routes.POST(req({ cookie }), ctx("refresh")),
      await routes.POST(
        req({ cookie, body: { publicKey: "k", userId: "user-1" } }),
        ctx("browser-key"),
      ),
    ];
    expect(answers.map(({ status }) => status)).toEqual([503, 503, 503, 503]);
    expect(await answers[3]!.json()).toMatchObject({ code: "SESSION_UNKNOWN" });
    expect(answers.flatMap(cookiesOf)).toEqual([]);
  });

  it("a sign-out still clears the cookies", async () => {
    const res = await routes.POST(req({ cookie, body: { userId: "user-1" } }), ctx("sign-out"));
    expect(res.status).toBe(200);
    expect(cookiesOf(res).every((c) => c.includes("Max-Age=0"))).toBe(true);
  });
});

describe("while the user pool's keys cannot be read (ACCESS-1248)", () => {
  it("no route says that the session ended", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async (url: string) =>
          String(url).includes("jwks.json")
            ? new Response("", { status: 503 })
            : Response.json({ AuthenticationResult: { IdToken: idToken, AccessToken: "access" } }),
        ),
    );
    const cookie = `${TOKEN_COOKIE}=${idToken}; ${SESSION_COOKIE}=refresh-abc`;
    const probe = await routes.GET(req({ method: "GET", cookie }), ctx());
    const refresh = await routes.POST(req({ cookie }), ctx("refresh"));
    expect([probe.status, refresh.status]).toEqual([503, 503]);
    expect(cookiesOf(refresh)).toEqual([]);
  });
});

describe("while the user pool takes requests and never answers (ACCESS-1248)", () => {
  // Each request ends with its own time limit alone, which the test makes short.
  beforeEach(() => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(new DOMException("", "TimeoutError")), 5);
      return limit.signal;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
  });
  afterEach(() => void vi.restoreAllMocks());
  const cookie = () => `${TOKEN_COOKIE}=${idToken}; ${SESSION_COOKIE}=refresh-abc`;

  it("the probe says that nobody knows", async () => {
    expect((await routes.GET(req({ method: "GET", cookie: cookie() }), ctx())).status).toBe(503);
  });

  it("a sign-out ends the session (ACCESS-1247)", async () => {
    const res = await routes.POST(
      req({ cookie: cookie(), body: { userId: "user-1" } }),
      ctx("sign-out"),
    );
    expect(res.status).toBe(200);
    expect(cookiesOf(res).every((c) => c.includes("Max-Age=0"))).toBe(true);
  });
});

describe("a sign-out while the user pool's keys cannot be read", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response("", { status: 503 })),
    );
  });
  const signOut = (userId: string, token: string) =>
    routes.POST(
      req({ cookie: `${token}${SESSION_COOKIE}=refresh-abc`, body: { userId } }),
      ctx("sign-out"),
    );
  const clears = (res: Response) =>
    res.status === 200 && cookiesOf(res).every((c) => c.includes("Max-Age=0"));

  it("leaves the session of another member, whom the token names (ACCESS-1246)", async () => {
    const spent = await signJwt(key, idClaims({ exp: Math.floor(Date.now() / 1000) - 60 }));
    for (const token of [idToken, spent]) {
      const res = await signOut("user-2", `${TOKEN_COOKIE}=${token}; `);
      expect(res.status).toBe(409);
      expect(cookiesOf(res)).toEqual([]);
    }
  });

  it("clears the cookies of this member, and without a token that names anybody", async () => {
    for (const token of [`${TOKEN_COOKIE}=${idToken}; `, `${TOKEN_COOKIE}=broken; `, ""]) {
      expect(clears(await signOut("user-1", token))).toBe(true);
    }
  });
});

describe("a session that the user pool ended", () => {
  it("gets the same words as no session at all", async () => {
    stubCognito(() => Response.json({ __type: "NotAuthorizedException" }, { status: 400 }));
    const cookie = `${SESSION_COOKIE}=spent`;
    const probe = await routes.GET(req({ method: "GET", cookie }), ctx());
    expect([probe.status, await probe.json()]).toEqual([200, { signedIn: false }]);
    const body = { publicKey: "k", userId: "user-1" };
    expect((await routes.POST(req({ cookie, body }), ctx("browser-key"))).status).toBe(401);
  });
});

describe("unknown actions", () => {
  it("404s rather than falling through to a default", async () => {
    expect((await routes.POST(req(), ctx("wat"))).status).toBe(404);
    expect((await routes.GET(req({ method: "GET" }), ctx("wat"))).status).toBe(404);
    // A POST to the probe path is not a probe.
    expect((await routes.POST(req(), ctx())).status).toBe(404);
  });
});

describe("on an app's own address", () => {
  const OWN_ORIGIN = "https://notes.cloud.example.com";
  const own = (cookie: string) =>
    req({
      cookie,
      origin: OWN_ORIGIN,
      viewerHost: "notes.cloud.example.com",
      hostMode: "own",
    });

  it("refreshes from __Host-sk_session into a __Host-sk_token at Path=/", async () => {
    const res = await routes.POST(own("__Host-sk_session=refresh-abc"), ctx("refresh"));
    expect(res.status).toBe(200);
    const cookies = cookiesOf(res);
    expect(cookies).toHaveLength(1);
    expect(cookies[0].startsWith("__Host-sk_token=")).toBe(true);
    expect(cookies[0]).toContain("Path=/;");
    expect(cookies[0]).toContain("Secure");
  });

  it("401s a plain sk_session there and asks Cognito nothing", async () => {
    const res = await routes.POST(own(`${SESSION_COOKIE}=planted`), ctx("refresh"));
    expect(res.status).toBe(401);
    expect(cognitoCalls).toEqual([]);
  });

  it("clears the __Host- cookies on a spent refresh token", async () => {
    stubCognito(
      () => new Response(JSON.stringify({ __type: "NotAuthorizedException" }), { status: 400 }),
    );
    const res = await routes.POST(own("__Host-sk_session=spent"), ctx("refresh"));
    expect(res.status).toBe(401);
    expect(cookiesOf(res).map((c) => c.split("=")[0])).toEqual([
      "__Host-sk_session",
      "__Host-sk_token",
    ]);
  });

  it("clears the __Host- cookies at Path=/ on sign-out", async () => {
    const res = await routes.POST(own("__Host-sk_session=x"), ctx("sign-out"));
    expect(res.status).toBe(200);
    const cookies = cookiesOf(res);
    expect(cookies.map((c) => c.split("=")[0])).toEqual(["__Host-sk_session", "__Host-sk_token"]);
    expect(cookies.every((c) => c.includes("Max-Age=0") && c.includes("Path=/;"))).toBe(true);
  });
});
