/**
 * Cookie mechanics and the mint/re-mint path.
 *
 * The cookie flags are the security property here: a refresh token that ends
 * up readable from JavaScript is the thing this whole layer exists to prevent,
 * so the flags are asserted individually rather than by string equality on the
 * whole header.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  SESSION_COOKIE,
  TOKEN_COOKIE,
  clearCookies,
  cookiePath,
  mintIdToken,
  parseCookieHeader,
  readCookie,
  requireSession,
  sessionCookie,
  setCookie,
  tokenCookie,
} from "../src/auth/session.js";
import { HOST_MODE_HEADER } from "../src/auth/cookies.js";
import { clearJwksCache } from "../src/auth/verify.js";
import type { MinimalRequest } from "../src/data-proxy.js";
import { makeKey, signJwt, type TestKey } from "./auth-jwt.js";

const REGION = "us-east-2";
const POOL = "us-east-2_TESTPOOL";
const CLIENT = "client-abc";

let key: TestKey;
let fetchMock: ReturnType<typeof vi.fn>;
const saved = { ...process.env };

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

function request(cookie?: string, hostMode?: string): MinimalRequest {
  const headers: Record<string, string> = {};
  if (cookie !== undefined) headers.cookie = cookie;
  if (hostMode !== undefined) headers[HOST_MODE_HEADER] = hostMode;
  return {
    method: "GET",
    url: "https://cdn.example.com/apps/notes/api/local-data/app-data/db/projects",
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: async () => "",
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

/** JWKS for every request; Cognito calls are opted into per test. */
function baseFetch() {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes("jwks.json")) {
      return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

beforeEach(async () => {
  key ??= await makeKey("kid-1");
  clearJwksCache();
  process.env.AWS_REGION = REGION;
  process.env.STARKEEP_USER_POOL_ID = POOL;
  process.env.STARKEEP_USER_POOL_CLIENT_ID = CLIENT;
  fetchMock = baseFetch();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe("cookie serialization", () => {
  it("scopes the session cookie to the app and marks it unreadable from script", () => {
    const header = sessionCookie("notes", "refresh-token-value", 3600);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/apps/notes");
    expect(header).toContain("Max-Age=3600");
    expect(header.startsWith(`${SESSION_COOKIE}=refresh-token-value`)).toBe(true);
  });

  it("gives the token cookie the same protections", () => {
    const header = tokenCookie("photos", "id-token-value", 3600);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/apps/photos");
  });

  it("scopes by app id so two apps on one distribution cannot see each other", () => {
    expect(cookiePath("notes")).toBe("/apps/notes");
    expect(cookiePath("photos")).toBe("/apps/photos");
  });

  it("percent-encodes a value that would otherwise break the header", () => {
    expect(setCookie("x", "a;b c", { path: "/" })).toContain("x=a%3Bb%20c");
  });

  it("sign-out emits a clearing cookie for both", () => {
    const cookies = clearCookies("notes");
    expect(cookies).toHaveLength(2);
    expect(cookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${TOKEN_COOKIE}=`))).toBe(true);
    for (const c of cookies) {
      expect(c).toContain("Max-Age=0");
      expect(c).toContain("Path=/apps/notes");
    }
  });
});

describe("cookie parsing", () => {
  it("reads a named cookie out of a multi-cookie header", () => {
    const req = request(`other=1; ${TOKEN_COOKIE}=abc; ${SESSION_COOKIE}=def`);
    expect(readCookie(req, TOKEN_COOKIE)).toBe("abc");
    expect(readCookie(req, SESSION_COOKIE)).toBe("def");
    expect(readCookie(req, "absent")).toBeNull();
  });

  it("survives a header with no cookies at all", () => {
    expect(parseCookieHeader(null)).toEqual({});
    expect(parseCookieHeader("")).toEqual({});
    expect(parseCookieHeader("junk")).toEqual({});
  });

  it("round-trips a percent-encoded value", () => {
    expect(parseCookieHeader(setCookie("x", "a;b", { path: "/" }).split(";")[0]).x).toBe("a;b");
  });
});

describe("mintIdToken", () => {
  it("uses a live sk_token without going to Cognito", async () => {
    const token = await signJwt(key, idClaims());
    const minted = await mintIdToken(request(`${TOKEN_COOKIE}=${token}`), "notes");
    expect(minted?.claims.sub).toBe("user-1");
    expect(minted?.setCookie).toBeUndefined();
    expect(fetchMock.mock.calls.every(([u]) => String(u).includes("jwks.json"))).toBe(true);
  });

  it("re-mints from sk_session when the token is within a minute of expiry", async () => {
    const nearlyDead = await signJwt(key, idClaims({ exp: Math.floor(Date.now() / 1000) + 30 }));
    const fresh = await signJwt(key, idClaims());
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          AuthenticationResult: { IdToken: fresh, AccessToken: "a", ExpiresIn: 3600 },
        }),
        { status: 200 },
      );
    });

    const minted = await mintIdToken(
      request(`${TOKEN_COOKIE}=${nearlyDead}; ${SESSION_COOKIE}=refresh-me`),
      "notes",
    );
    expect(minted?.token).toBe(fresh);
    expect(minted?.setCookie).toContain(`${TOKEN_COOKIE}=`);
    expect(minted?.setCookie).toContain("Path=/apps/notes");
  });

  it("returns null with no cookies at all", async () => {
    expect(await mintIdToken(request(), "notes")).toBeNull();
    expect(await requireSession(request())).toBeNull();
  });

  it("treats a spent refresh token as signed out rather than an error", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
      }
      return new Response(JSON.stringify({ __type: "NotAuthorizedException" }), { status: 400 });
    });
    await expect(mintIdToken(request(`${SESSION_COOKIE}=spent`), "notes")).resolves.toBeNull();
  });

  it("returns null when the deployment has no user pool configured", async () => {
    delete process.env.STARKEEP_USER_POOL_ID;
    const token = await signJwt(key, idClaims());
    expect(await mintIdToken(request(`${TOKEN_COOKIE}=${token}`), "notes")).toBeNull();
  });

  it("does not accept a token signed for a different pool client", async () => {
    const foreign = await signJwt(key, idClaims({ aud: "another-client" }));
    expect(await requireSession(request(`${TOKEN_COOKIE}=${foreign}`))).toBeNull();
  });
});

describe("the platform's sign-in addresses", () => {
  it("names the app and a return path under its mount", async () => {
    const { signInAddress, signOutAddress } = await import("../src/auth/cookies.js");
    expect(signInAddress("photos")).toBe("/auth/start?app=photos&return=%2Fapps%2Fphotos%2F");
    expect(signInAddress("photos", "/apps/photos/album/1?x=y")).toBe(
      "/auth/start?app=photos&return=%2Fapps%2Fphotos%2Falbum%2F1%3Fx%3Dy",
    );
    expect(signOutAddress("notes")).toBe("/auth/sign-out?app=notes");
  });
});

/**
 * An app on its own address (STA-95). A sibling host's page can set a cookie
 * for the parent domain, so the app's cookies carry the `__Host-` prefix, which
 * the browser refuses from any host but the app's own, and the app reads only
 * those names there.
 */
describe("an app on its own address", () => {
  const OWN = "__Host-sk_token";
  const OWN_SESSION = "__Host-sk_session";

  it("names its cookies with the __Host- prefix at Path=/, Secure and SameSite=Lax", () => {
    for (const header of [
      sessionCookie("dice", "refresh", 3600, "own"),
      tokenCookie("dice", "id", 3600, "own"),
    ]) {
      expect(header.startsWith("__Host-sk_")).toBe(true);
      expect(header).toContain("Path=/;");
      expect(header).not.toContain("Domain=");
      expect(header).toContain("Secure");
      expect(header).toContain("HttpOnly");
      expect(header).toContain("SameSite=Lax");
    }
    expect(cookiePath("dice", "own")).toBe("/");
  });

  it("keeps Secure on a __Host- cookie even when a caller turns it off", () => {
    expect(setCookie(OWN, "v", { path: "/", secure: false })).toContain("Secure");
    expect(setCookie("plain", "v", { path: "/", secure: false })).not.toContain("Secure");
  });

  it("clears both __Host- cookies at Path=/ on sign-out", () => {
    const cookies = clearCookies("dice", "own");
    expect(cookies.map((c) => c.split("=")[0])).toEqual([OWN_SESSION, OWN]);
    for (const c of cookies) {
      expect(c).toContain("Max-Age=0");
      expect(c).toContain("Path=/;");
    }
  });

  it("keeps today's names and path on the shared address", () => {
    expect(sessionCookie("dice", "r", 60).startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(cookiePath("dice")).toBe("/apps/dice");
  });

  it("uses a live __Host-sk_token when the edge says the host is the app's own", async () => {
    const token = await signJwt(key, idClaims());
    const minted = await mintIdToken(request(`${OWN}=${token}`, "own"), "dice");
    expect(minted?.claims.sub).toBe("user-1");
  });

  it("ignores a plain sk_token on the app's own address, as another app's page could plant it", async () => {
    const planted = await signJwt(key, idClaims({ sub: "attacker" }));
    expect(await requireSession(request(`${TOKEN_COOKIE}=${planted}`, "own"))).toBeNull();
    expect(
      await mintIdToken(request(`${TOKEN_COOKIE}=${planted}; ${SESSION_COOKIE}=r`, "own"), "dice"),
    ).toBeNull();
  });

  it("acts as the member, not the planter, when both a planted and a real cookie arrive", async () => {
    const planted = await signJwt(key, idClaims({ sub: "attacker" }));
    const real = await signJwt(key, idClaims({ sub: "member" }));
    // Chromium and Firefox send the planted cookie after the real one.
    const claims = await requireSession(
      request(`${OWN}=${real}; ${TOKEN_COOKIE}=${planted}`, "own"),
    );
    expect(claims?.sub).toBe("member");
  });

  it("re-mints into a __Host- cookie at Path=/", async () => {
    const fresh = await signJwt(key, idClaims());
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("jwks.json")) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          AuthenticationResult: { IdToken: fresh, AccessToken: "a", ExpiresIn: 3600 },
        }),
        { status: 200 },
      );
    });
    const minted = await mintIdToken(request(`${OWN_SESSION}=refresh-me`, "own"), "dice");
    expect(minted?.setCookie?.startsWith(`${OWN}=`)).toBe(true);
    expect(minted?.setCookie).toContain("Path=/;");
  });

  it("ignores __Host- cookies on the shared address, where the platform never sets them", async () => {
    const token = await signJwt(key, idClaims());
    expect(await requireSession(request(`${OWN}=${token}`))).toBeNull();
    expect(await requireSession(request(`${OWN}=${token}`, "shared"))).toBeNull();
  });
});
