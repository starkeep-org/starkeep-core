/**
 * Browser keys (STA-95): the app's server forwards a browser's public key to
 * the platform under the app's signature and the member's token, and the
 * session route does so for the signed-in member only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBrowserKey } from "../src/browser-keys";
import { createSessionRoutes } from "../src/auth/routes.js";
import { TOKEN_COOKIE } from "../src/auth/session.js";
import { clearJwksCache } from "../src/auth/verify.js";
import type { MinimalRequest } from "../src/data-proxy.js";
import { makeKey, signJwt, type TestKey } from "./auth-jwt.js";

vi.mock("../src/credentials", async (orig) => ({
  ...(await orig<typeof import("../src/credentials")>()),
  loadAppCredentials: async (appId: string) => ({
    appId,
    hmacSecret: "s",
    dataServerUrl: `${BASE}/apps/${appId}`,
  }),
}));

const BASE = "https://abc.execute-api.us-east-1.amazonaws.com";
const REGION = "us-east-2";
const POOL = "us-east-2_TESTPOOL";
const CLIENT = "client-abc";
const ORIGIN = "https://cdn.example.com";
const saved = { ...process.env };

let key: TestKey;
let idToken: string;
let platformCalls: Array<{ url: string; init: RequestInit }>;
let platformAnswer: () => Response;

beforeEach(async () => {
  key ??= await makeKey("kid-1");
  idToken = await signJwt(key, {
    iss: `https://cognito-idp.${REGION}.amazonaws.com/${POOL}`,
    aud: CLIENT,
    token_use: "id",
    sub: "user-1",
    email: "a@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  clearJwksCache();
  process.env.AWS_REGION = REGION;
  process.env.STARKEEP_USER_POOL_ID = POOL;
  process.env.STARKEEP_USER_POOL_CLIENT_ID = CLIENT;
  platformCalls = [];
  platformAnswer = () => Response.json({ keyId: "k1" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
      }
      platformCalls.push({ url: String(url), init });
      return platformAnswer();
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe("registerBrowserKey", () => {
  it("posts the key under the app's signature and the member's token", async () => {
    expect(await registerBrowserKey("dice", { userToken: "tok", publicKey: "spki" })).toEqual({
      ok: true,
      keyId: "k1",
    });
    const [call] = platformCalls;
    expect(call!.url).toBe(`${BASE}/apps/dice/browser/keys`);
    expect(call!.init.method).toBe("POST");
    const headers = call!.init.headers as Record<string, string>;
    expect(headers["X-Starkeep-User-Token"]).toBe("tok");
    expect(headers["X-Starkeep-App-Sig"]).toBeTruthy();
    expect(JSON.parse(String(call!.init.body))).toEqual({ publicKey: "spki" });
  });

  it("reports the platform's refusal", async () => {
    platformAnswer = () => Response.json({ error: "taken" }, { status: 409 });
    expect(await registerBrowserKey("dice", { userToken: "tok", publicKey: "spki" })).toEqual({
      ok: false,
      status: 409,
      error: "taken",
    });
  });
});

describe("POST /api/session/browser-key", () => {
  const routes = createSessionRoutes({ appId: "dice" });
  const ctx = { params: Promise.resolve({ action: ["browser-key"] }) };

  function req(opts: { cookie?: string; body?: string; origin?: string } = {}): MinimalRequest {
    const headers: Record<string, string> = { origin: opts.origin ?? ORIGIN };
    if (opts.cookie) headers.cookie = opts.cookie;
    return {
      method: "POST",
      url: `${ORIGIN}/apps/dice/api/session/browser-key`,
      headers: { get: (n) => headers[n.toLowerCase()] ?? null },
      text: async () => opts.body ?? JSON.stringify({ publicKey: "spki" }),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  }

  it("forwards the key with the signed-in member's token", async () => {
    const res = await routes.POST(req({ cookie: `${TOKEN_COOKIE}=${idToken}` }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ keyId: "k1" });
    const headers = platformCalls[0]!.init.headers as Record<string, string>;
    expect(headers["X-Starkeep-User-Token"]).toBe(idToken);
  });

  it("registers a key for the person it names (ACCESS-1266)", async () => {
    const cookie = `${TOKEN_COOKIE}=${idToken}`;
    const body = JSON.stringify({ publicKey: "spki", userId: "user-1" });
    expect((await routes.POST(req({ cookie, body }), ctx)).status).toBe(200);
    expect(JSON.parse(String(platformCalls[0]!.init.body))).toEqual({ publicKey: "spki" });
  });

  it("refuses a key that names another person than the session's, and forwards nothing (ACCESS-1266)", async () => {
    const cookie = `${TOKEN_COOKIE}=${idToken}`;
    for (const userId of ["user-2", "", 7, null]) {
      const body = JSON.stringify({ publicKey: "spki", userId });
      expect((await routes.POST(req({ cookie, body }), ctx)).status, String(userId)).toBe(409);
    }
    expect(platformCalls).toEqual([]);
  });

  it("refuses a signed-out browser and forwards nothing", async () => {
    expect((await routes.POST(req(), ctx)).status).toBe(401);
    expect(platformCalls).toEqual([]);
  });

  it("calls a platform that does not know the member's good token a fault, not the end of the session (ACCESS-1248)", async () => {
    const cookie = `${TOKEN_COOKIE}=${idToken}`;
    for (const [answer, status, code] of [
      [401, 503, "SESSION_UNKNOWN"],
      [403, 403, undefined],
      [503, 503, undefined],
    ] as const) {
      platformAnswer = () => Response.json({ error: "no" }, { status: answer });
      const res = await routes.POST(req({ cookie }), ctx);
      expect(res.status, String(answer)).toBe(status);
      expect(((await res.json()) as { code?: string }).code).toBe(code);
    }
  });

  it("refuses a page on another origin", async () => {
    const res = await routes.POST(
      req({ cookie: `${TOKEN_COOKIE}=${idToken}`, origin: "https://evil.example" }),
      ctx,
    );
    expect(res.status).toBe(403);
    expect(platformCalls).toEqual([]);
  });

  it("refuses a body without a key", async () => {
    for (const body of ["{}", "nope"]) {
      const res = await routes.POST(req({ cookie: `${TOKEN_COOKIE}=${idToken}`, body }), ctx);
      expect(res.status).toBe(400);
    }
  });
});

describe("GET /api/session?include=access", () => {
  const routes = createSessionRoutes({ appId: "dice" });
  const ctx = { params: Promise.resolve({ action: [] as string[] }) };

  function req(opts: { cookie?: string; query?: string } = {}): MinimalRequest {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    return {
      method: "GET",
      url: `${ORIGIN}/apps/dice/api/session${opts.query ?? "?include=access"}`,
      headers: { get: (n) => headers[n.toLowerCase()] ?? null },
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  }

  const installed = {
    allAccess: false,
    grants: [{ typeId: "image/jpeg", access: "readwrite" }],
    labelKeys: ["faces"],
  };

  it("adds the app's installed grants and label keys, read under the member's token", async () => {
    platformAnswer = () => Response.json(installed);
    const res = await routes.GET(req({ cookie: `${TOKEN_COOKIE}=${idToken}` }), ctx);
    expect(await res.json()).toEqual({
      signedIn: true,
      email: "a@example.com",
      userId: "user-1",
      grants: installed.grants,
      labelKeys: installed.labelKeys,
    });
    const [call] = platformCalls;
    expect(call!.url).toBe(`${BASE}/apps/dice/data/access`);
    const headers = call!.init.headers as Record<string, string>;
    expect(headers["X-Starkeep-User-Token"]).toBe(idToken);
    expect(headers["X-Starkeep-App-Sig"]).toBeTruthy();
  });

  it("asks the platform nothing for a plain probe or a signed-out browser", async () => {
    const plain = await routes.GET(req({ cookie: `${TOKEN_COOKIE}=${idToken}`, query: "" }), ctx);
    expect(await plain.json()).toEqual({
      signedIn: true,
      email: "a@example.com",
      userId: "user-1",
    });
    expect(await (await routes.GET(req(), ctx)).json()).toEqual({ signedIn: false });
    expect(platformCalls).toEqual([]);
  });

  it("answers the member without the fields when the platform does not answer them", async () => {
    for (const answer of [
      () => Response.json({ error: "down" }, { status: 503 }),
      () => Response.json({ ...installed, allAccess: true }),
      () => Response.json({ grants: "x" }),
    ]) {
      platformAnswer = answer;
      const res = await routes.GET(req({ cookie: `${TOKEN_COOKIE}=${idToken}` }), ctx);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        signedIn: true,
        email: "a@example.com",
        userId: "user-1",
      });
    }
  });
});
