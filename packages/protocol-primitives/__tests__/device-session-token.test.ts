/**
 * A device's credential for the cloud: when it refreshes, when it stops, and
 * where it goes.
 *
 * Three properties matter. A token near expiry is refreshed before it is sent,
 * so a sync pass never spends its window on 401s. Signing out stops the next
 * request rather than the one fifteen minutes later. And the token goes only to
 * the data plane — the same `fetch` downloads from presigned S3 and CloudFront
 * URLs, which have no business seeing a bearer credential.
 */
import { describe, it, expect, vi } from "vitest";
import {
  CognitoError,
  createCloudTokenSource,
  idTokenClaims,
  REFRESH_MARGIN_MS,
  SignedOutError,
  USER_TOKEN_HEADER,
  withUserToken,
  type AuthTokens,
  type CognitoClient,
} from "../src/index.js";
import { memorySessionStore } from "./helpers/memory-session-store.js";

const T0 = 1_800_000_000_000;

const LIFETIME_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;
const CHANNEL = "https://d111.cloudfront.net/apps/starkeep-drive";

/** A JWT whose claims segment is the only meaningful part, with its times by the cloud's clock. */
function idTokenIssuedAt(iatMs: number, tag: string): string {
  const iat = Math.floor(iatMs / 1000);
  const exp = iat + LIFETIME_MS / 1000;
  const payload = Buffer.from(JSON.stringify({ iat, exp, tag }), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `header.${payload}.signature`;
}

/** A device, its pool and its cloud. The device's clock runs `aheadMs` ahead of the cloud's. */
function setup(options: { aheadMs?: number } = {}) {
  let cloudClock = T0;
  let aheadMs = options.aheadMs ?? 0;
  let issued = 0;
  const refresh = vi.fn(async (refreshToken: string): Promise<AuthTokens> => {
    issued += 1;
    return {
      accessToken: "access",
      idToken: idTokenIssuedAt(cloudClock, `id-${issued}`),
      refreshToken,
      expiresIn: LIFETIME_MS / 1000,
    };
  });
  const client: CognitoClient = {
    refresh,
    signIn: () => Promise.reject(new Error("not used")),
    setNewPassword: () => Promise.reject(new Error("not used")),
    revoke: () => Promise.reject(new Error("not used")),
  };
  const store = memorySessionStore();
  const rejected: string[] = [];
  const tokens = createCloudTokenSource({
    client,
    store,
    now: () => cloudClock + aheadMs,
    onRejected: (r) => rejected.push(r),
  });
  // The cloud refuses a token that ended by the cloud's own clock.
  const cloud = (async (_input: unknown, init?: RequestInit) => {
    const token = new Headers(init?.headers).get(USER_TOKEN_HEADER) ?? "";
    const live = (idTokenClaims(token).exp ?? 0) * 1000 > cloudClock;
    return new Response("{}", { status: live ? 200 : 401 });
  }) as typeof fetch;
  const channel = withUserToken(cloud, CHANNEL, tokens);
  /** Sync once, and return the status the cloud answered. */
  const sync = async () => (await channel(`${CHANNEL}/sync/exchange`)).status;

  return {
    tokens,
    store,
    refresh,
    rejected,
    sync,
    /** Sync every 30 seconds for `ms`, and return the status of each sync. */
    async syncFor(ms: number) {
      const statuses: number[] = [];
      for (let elapsed = 0; elapsed < ms; elapsed += 30_000) {
        statuses.push(await sync());
        cloudClock += 30_000;
      }
      return statuses;
    },
    advance(ms: number) {
      cloudClock += ms;
    },
    /** Set how far the device's clock runs ahead of the cloud's. A negative value runs behind. */
    setAhead(ms: number) {
      aheadMs = ms;
    },
    async signIn() {
      await store.write({ refreshToken: "r1", email: "a@example.com" });
    },
  };
}

describe("the token source", () => {
  it("has no token for a device that never signed in, and asks Cognito nothing", async () => {
    const { tokens, refresh } = setup();
    expect(await tokens.current()).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes once, then serves the cached token while it is fresh", async () => {
    const env = setup();
    await env.signIn();

    const first = await env.tokens.current();
    env.advance(5 * 60_000);
    const second = await env.tokens.current();

    expect(first).toBe(second);
    expect(env.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes ahead of expiry rather than sending a token about to lapse", async () => {
    const env = setup();
    await env.signIn();

    const first = await env.tokens.current();
    env.advance(15 * 60_000 - REFRESH_MARGIN_MS + 1);
    const second = await env.tokens.current();

    expect(second).not.toBe(first);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("refreshes a token with less left than a caller asks for, and serves it to the next request", async () => {
    // A notice ticket ends with the token it came from, so the notice
    // connection asks for a token with most of its life left (STA-353).
    const env = setup();
    await env.signIn();

    const first = await env.tokens.current();
    env.advance(4 * 60_000);
    expect(await env.tokens.current({ minRemainingMs: 10 * 60_000 })).toBe(first);
    env.advance(2 * 60_000);
    const renewed = await env.tokens.current({ minRemainingMs: 10 * 60_000 });

    expect(renewed).not.toBe(first);
    expect(await env.tokens.current()).toBe(renewed);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("serves a token without readable times for thirteen minutes, not once", async () => {
    const env = setup();
    await env.signIn();
    env.refresh.mockResolvedValue({
      accessToken: "access",
      idToken: "no-readable-claims",
      refreshToken: "r1",
      expiresIn: 900,
    });

    await env.tokens.current();
    env.advance(13 * 60_000 - 1);
    await env.tokens.current();
    expect(env.refresh).toHaveBeenCalledTimes(1);

    env.advance(1);
    await env.tokens.current();
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps a live token when the renewal for a ticket gets no answer from the pool", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    env.advance(6 * 60_000);
    env.refresh.mockRejectedValue(new TypeError("fetch failed"));

    expect(await env.tokens.current({ minRemainingMs: 10 * 60_000 })).toBe(token);
    expect(await env.tokens.current()).toBe(token);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps a live token when the clock goes back an hour while the pool does not answer", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    env.advance(5 * 60_000);
    env.setAhead(-HOUR_MS);
    env.refresh.mockRejectedValue(new TypeError("fetch failed"));

    expect(await env.sync()).toBe(200);
    expect(await env.tokens.current()).toBe(token);
    // The renewal after the clock change was tried once, not once per request.
    expect(env.refresh).toHaveBeenCalledTimes(2);

    // The token's age restarted, so it ends at the cloud before it looks old.
    env.advance(11 * 60_000);
    env.refresh.mockRestore();
    expect(await env.sync()).toBe(401);
    expect(await env.sync()).toBe(200);
  });

  it("shares one refresh between requests that arrive together", async () => {
    const env = setup();
    await env.signIn();

    const results = await Promise.all([
      env.tokens.current(),
      env.tokens.current(),
      env.tokens.current(),
    ]);

    expect(new Set(results).size).toBe(1);
    expect(env.refresh).toHaveBeenCalledTimes(1);
  });

  it("stops at once when the user signs out, not when the cached token expires", async () => {
    const env = setup();
    await env.signIn();
    expect(await env.tokens.current()).not.toBeNull();

    await env.store.clear();

    expect(await env.tokens.current()).toBeNull();
  });

  it("drops the cache when a different sign-in replaces the session", async () => {
    const env = setup();
    await env.signIn();
    const first = await env.tokens.current();

    await env.store.write({ refreshToken: "r2", email: "b@example.com" });
    const second = await env.tokens.current();

    expect(second).not.toBe(first);
    expect(env.refresh).toHaveBeenLastCalledWith("r2");
  });

  it("returns no token when the pool rejects the refresh token, and the session ends", async () => {
    const env = setup();
    await env.signIn();
    env.refresh.mockRejectedValueOnce(new CognitoError("NotAuthorizedException", "revoked", 400));

    expect(await env.tokens.current()).toBeNull();
    expect(await env.store.read()).toBeNull();
    expect(env.rejected).toEqual(["revoked"]);
  });

  it("keeps the session when the pool cannot be reached", async () => {
    const env = setup();
    await env.signIn();
    env.refresh.mockRejectedValueOnce(new TypeError("Network request failed"));

    expect(await env.tokens.current()).toBeNull();
    expect(await env.store.read()).not.toBeNull();
  });
});

describe("a device whose clock is not the cloud's", () => {
  it("an hour behind, is never refused for an expired token in three hours of syncs (SYNC-470)", async () => {
    const env = setup({ aheadMs: -HOUR_MS });
    await env.signIn();

    const statuses = await env.syncFor(3 * HOUR_MS);

    expect(statuses).toHaveLength(360);
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
  });

  it("an hour ahead, renews its token about every thirteen minutes (SYNC-471)", async () => {
    const env = setup({ aheadMs: HOUR_MS });
    await env.signIn();

    const statuses = await env.syncFor(HOUR_MS);

    expect(statuses.filter((s) => s !== 200)).toEqual([]);
    // At minutes 0, 13, 26, 39 and 52.
    expect(env.refresh).toHaveBeenCalledTimes(5);
  });

  it("costs at most one extra renewal and no refusal when a clock an hour off is set right (SYNC-472)", async () => {
    for (const aheadMs of [HOUR_MS, -HOUR_MS]) {
      const env = setup({ aheadMs });
      await env.signIn();

      const before = await env.syncFor(5 * 60_000);
      env.setAhead(0);
      const after = await env.syncFor(30 * 60_000);

      expect([...before, ...after].filter((s) => s !== 200)).toEqual([]);
      // A right clock renews at minutes 0, 13 and 26 of the 35.
      expect(env.refresh.mock.calls.length, `${aheadMs} ms ahead`).toBeLessThanOrEqual(4);
    }
  });

  it("renews before its first request after a sleep past the token's end (SYNC-473)", async () => {
    const env = setup();
    await env.signIn();
    expect(await env.sync()).toBe(200);

    env.advance(2 * HOUR_MS);

    expect(await env.sync()).toBe(200);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("sends a new token after the cloud refuses one that a clock set back made look young (SYNC-474)", async () => {
    const env = setup();
    await env.signIn();
    expect(await env.sync()).toBe(200);
    env.advance(12 * 60_000);
    env.setAhead(-10 * 60_000);
    env.advance(4 * 60_000);

    expect(await env.sync()).toBe(401);
    env.advance(30_000);

    expect(await env.sync()).toBe(200);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });
});

describe("a token the cloud refused", () => {
  /** The channel's `fetch` against a cloud that answers 401 to every request. */
  function refusingChannel(env: ReturnType<typeof setup>) {
    const refuse = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    return withUserToken(refuse, CHANNEL, env.tokens);
  }

  it("causes one renewal a minute when the cloud refuses every token", async () => {
    const env = setup();
    await env.signIn();
    const channel = refusingChannel(env);

    // A request every five seconds, from second 0 to second 295.
    for (let i = 0; i < 60; i++) {
      expect((await channel(`${CHANNEL}/sync/exchange`)).status).toBe(401);
      env.advance(5_000);
    }

    // The first token, and one after each refusal at seconds 0, 60, 120, 180 and 240.
    expect(env.refresh).toHaveBeenCalledTimes(6);
  });

  it("causes one renewal when the cloud refuses several requests together", async () => {
    const env = setup();
    await env.signIn();
    await env.tokens.current();
    const channel = refusingChannel(env);

    await Promise.all([1, 2, 3].map((i) => channel(`${CHANNEL}/sync/${i}`)));
    await env.tokens.current();
    await env.tokens.current();

    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("still serves another channel while the pool is unreachable", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    env.refresh.mockRejectedValue(new TypeError("fetch failed"));

    // As the cloud answers on the channel of an app that it does not hold.
    expect((await refusingChannel(env)(`${CHANNEL}/sync/exchange`)).status).toBe(401);

    expect(await env.sync()).toBe(200);
    expect(await env.tokens.current()).toBe(token);
    // The renewal after the refusal was tried once, not once per request.
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("is not served to a person who signed out while the pool did not answer", async () => {
    const env = setup();
    await env.signIn();
    env.tokens.refused((await env.tokens.current())!);
    env.refresh.mockImplementationOnce(async () => {
      await env.store.clear();
      throw new TypeError("fetch failed");
    });

    expect(await env.tokens.current()).toBeNull();
  });

  it("is not served to a person who signed in again while the pool did not answer", async () => {
    const env = setup();
    await env.signIn();
    env.tokens.refused((await env.tokens.current())!);
    env.refresh.mockImplementationOnce(async () => {
      await env.store.write({ refreshToken: "r2", email: "b@example.com" });
      throw new TypeError("fetch failed");
    });

    expect(await env.tokens.current()).toBeNull();
    await env.tokens.current();
    expect(env.refresh).toHaveBeenLastCalledWith("r2");
  });

  it("is renewed once the pool answers again", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    env.refresh.mockRejectedValueOnce(new TypeError("fetch failed"));
    env.tokens.refused(token!);
    expect(await env.tokens.current()).toBe(token);

    env.advance(60_000);
    env.tokens.refused(token!);

    expect(await env.tokens.current()).not.toBe(token);
  });

  it("is not served past its own end while the pool is unreachable", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    env.advance(LIFETIME_MS - REFRESH_MARGIN_MS);
    env.refresh.mockRejectedValue(new TypeError("fetch failed"));
    env.tokens.refused(token!);

    expect(await env.tokens.current()).toBeNull();
  });

  it("leaves the token of a renewal that was in flight", async () => {
    const env = setup();
    await env.signIn();
    const older = await env.tokens.current();
    // A notice ticket asks for more life than the token has left.
    env.advance(5 * 60_000);
    const renewal = env.tokens.current({ minRemainingMs: 12 * 60_000 });
    env.tokens.refused(older!);
    const newer = await renewal;

    expect(newer).not.toBe(older);
    expect(await env.tokens.current()).toBe(newer);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("leaves a newer token in the cache", async () => {
    const env = setup();
    await env.signIn();
    const older = await env.tokens.current();
    env.advance(14 * 60_000);
    const newer = await env.tokens.current();

    env.tokens.refused(older!);

    expect(await env.tokens.current()).toBe(newer);
    expect(env.refresh).toHaveBeenCalledTimes(2);
  });

  it("counts a refusal again after the clock went back", async () => {
    const env = setup();
    await env.signIn();
    env.tokens.refused((await env.tokens.current())!);
    env.setAhead(-HOUR_MS);
    const second = await env.tokens.current();

    env.tokens.refused(second!);

    expect(await env.tokens.current()).not.toBe(second);
  });

  it("yields no token after a sign-out, and asks the pool nothing", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();
    await env.store.clear();

    env.tokens.refused(token!);

    expect(await env.tokens.current()).toBeNull();
    expect(env.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the sign-in, which only the pool's own rejection ends", async () => {
    const env = setup();
    await env.signIn();

    env.tokens.refused((await env.tokens.current())!);

    expect(await env.store.read()).not.toBeNull();
    env.refresh.mockRejectedValueOnce(new CognitoError("NotAuthorizedException", "revoked", 400));
    expect(await env.tokens.current()).toBeNull();
    expect(await env.store.read()).toBeNull();
    expect(env.rejected).toEqual(["revoked"]);
  });

  it("stays in the cache when a URL outside the channel answers 401", async () => {
    const env = setup();
    await env.signIn();
    const token = await env.tokens.current();

    const res = await refusingChannel(env)("https://bucket.s3.amazonaws.com/common-data/x");

    expect(res.status).toBe(401);
    expect(await env.tokens.current()).toBe(token);
  });
});

describe("the channel fetch", () => {
  function recordingFetch() {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const impl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    });
    return { seen, impl: impl as unknown as typeof fetch };
  }

  it("adds the ID token to data-plane requests and keeps the caller's headers", async () => {
    const env = setup();
    await env.signIn();
    const { seen, impl } = recordingFetch();

    await withUserToken(
      impl,
      CHANNEL,
      env.tokens,
    )(`${CHANNEL}/sync/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });

    expect(seen[0]!.headers.get(USER_TOKEN_HEADER)).toBe(await env.tokens.current());
    expect(seen[0]!.headers.get("Content-Type")).toBe("application/json");
  });

  it("sends nothing to a presigned URL outside the channel", async () => {
    const env = setup();
    await env.signIn();
    const { seen, impl } = recordingFetch();

    await withUserToken(
      impl,
      CHANNEL,
      env.tokens,
    )("https://bucket.s3.amazonaws.com/common-data/x?X-Amz-Signature=abc");

    expect(seen[0]!.headers.get(USER_TOKEN_HEADER)).toBeNull();
    expect(env.refresh).not.toHaveBeenCalled();
  });

  it("refuses a data-plane request with no session, saying why", async () => {
    const env = setup();
    const { impl } = recordingFetch();

    await expect(
      withUserToken(impl, CHANNEL, env.tokens)(`${CHANNEL}/sync/exchange`),
    ).rejects.toBeInstanceOf(SignedOutError);
    expect(impl).not.toHaveBeenCalled();
  });
});
