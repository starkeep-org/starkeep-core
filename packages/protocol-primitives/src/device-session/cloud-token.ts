/**
 * How a device proves itself to the cloud: its Cognito ID token.
 *
 * ## Why a token, and why this one
 *
 * The cloud data plane authenticates servers by HMAC against a per-app secret,
 * and a device must not hold that secret: it is symmetric, so a device holding
 * it **is** the app, and revoking it after a lost device breaks every other
 * client of the app. So a device presents the one credential it already earned
 * by signing in, and the cloud takes a separate branch for a token that arrives
 * with no app signature.
 *
 * The token comes from the pool's **device** app client, never the admin one.
 * That is what lets the cloud accept it alone: cloud app Lambdas forward
 * admin-client tokens and are untrusted code, so the cloud refuses those
 * without an HMAC, and only a device-client token passes the device branch.
 *
 * ## Freshness
 *
 * Device ID tokens live 15 minutes. The sync engine's signing hook is
 * synchronous, so the token is attached in the channel's `fetch` instead, which
 * can await: {@link CloudTokenSource.current} hands back the cached token,
 * refreshing first when it is within {@link REFRESH_MARGIN_MS} of its end. One
 * refresh is in flight at a time however many requests ask.
 *
 * The pool's clock writes a token's `iat` and `exp`, and the device's clock may
 * be wrong. So the device never compares the two clocks: `exp - iat` gives the
 * token's life, and the device's clock alone gives the token's age, counted
 * from the moment the device asked for the token. The wall clock measures the
 * age because the wall clock counts the time a device sleeps. A negative age
 * means that the clock went back, and the device refreshes. A clock that goes
 * back by less than the age makes the token look younger than it is, so
 * {@link withUserToken} reports a token the cloud refused, and the next request
 * refreshes.
 *
 * ## Signing out takes effect at once
 *
 * The stored session is read on every call, not only on refresh. Clear the
 * session and the next request goes out with no token, rather than riding the
 * cache for up to 15 minutes after the person said stop.
 */

import { idTokenClaims, type CognitoClient } from "./cognito-client.js";
import { loadStoredSession, refreshSession, type SessionStore } from "./session.js";
import { tokenLifeMs } from "../token-life.js";

/** The header the cloud data server reads a user's ID token from. */
export const USER_TOKEN_HEADER = "X-Starkeep-User-Token";

/**
 * Refresh this long before a token's end. Covers a request that starts just
 * before the end and lands just after it.
 */
export const REFRESH_MARGIN_MS = 2 * 60_000;

/** The longest an ID token lives, as the pool's device clients set it. */
const ID_TOKEN_LONGEST_SECONDS = 15 * 60;

/**
 * At most one refusal in this time causes a refresh. The cloud also
 * answers 401 for reasons that no new token cures, such as an app missing from
 * the cloud, and those must not cause a refresh per request.
 */
const REFUSAL_INTERVAL_MS = 60_000;

/** Thrown for a data-plane request when the device has no session to send. */
export class SignedOutError extends Error {
  constructor() {
    super("Sign in to sync");
    this.name = "SignedOutError";
  }
}

export interface CloudTokenSource {
  /**
   * A live ID token, or null when the device has no session or the pool ended
   * it. `minRemainingMs` refreshes a cached token with less life left than
   * that, as a notice ticket needs, whose life ends with the token's. When the
   * pool does not answer, the caller gets the cached token with less life than
   * it asked for, until {@link REFRESH_MARGIN_MS} before the token's end.
   */
  current(options?: { minRemainingMs?: number }): Promise<string | null>;
  /**
   * The cloud answered 401 to `token`. When it is the cached one, the next
   * {@link current} refreshes. Touches neither the pool nor the stored session:
   * a refusal by the cloud never ends a sign-in.
   */
  refused(token: string): void;
}

export interface CloudTokenSourceOptions {
  readonly client: CognitoClient;
  // The token source reads and refreshes the session; which client issued it
  // is the host's business, so any session store will do.
  readonly store: SessionStore<unknown>;
  readonly now?: () => number;
  /**
   * Called when the pool rejects the stored refresh token and the session
   * ends, so the host can stop sync and say "Sign in to sync".
   */
  readonly onRejected?: (reason: string) => void;
}

interface Cached {
  readonly idToken: string;
  /** When the device asked the pool for the token, by the device's clock. */
  readonly askedAtMs: number;
  readonly lifeMs: number;
  /** The refresh token it came from. A different stored one means a different sign-in. */
  readonly refreshToken: string;
  /** The cloud refused it, so the next request asks the pool for another. */
  readonly refused: boolean;
}

export function createCloudTokenSource(options: CloudTokenSourceOptions): CloudTokenSource {
  const now = options.now ?? Date.now;
  let cached: Cached | null = null;
  let inFlight: Promise<string | null> | null = null;
  /** When a refusal last caused a refresh, by the device's clock. */
  let refusedAtMs: number | null = null;

  async function refresh(retry = true): Promise<string | null> {
    const session = await loadStoredSession(options.store);
    if (!session) return null;
    const askedAtMs = now();
    const outcome = await refreshSession(options.client, options.store, session);
    // The person signed out or in again mid-refresh. Start over from what the
    // store holds now, once: no session there answers null, a new one refreshes.
    if (outcome.kind === "superseded" && retry) return refresh(false);
    if (outcome.kind === "offline" && cached) {
      // The token serves until the margin before its end, unless the person
      // signed out or in again mid-refresh. A refusal does not change that:
      // one channel's says nothing about the others, such as when the cloud
      // lacks that channel's app.
      // A clock that went back past the moment of asking leaves the age
      // unknown, so the age restarts, and the cloud's refusal marks the end.
      const kept = {
        ...cached,
        askedAtMs: Math.min(cached.askedAtMs, now()),
        refused: false,
      };
      const stored = await options.store.read();
      if (stored?.refreshToken === kept.refreshToken && hasLeft(kept, REFRESH_MARGIN_MS)) {
        cached = kept;
        return kept.idToken;
      }
    }
    if (outcome.kind !== "live" || !outcome.session.tokens) {
      // "offline" leaves the session standing and the request to fail as a
      // network error, which is what it is; "rejected" has already cleared it.
      cached = null;
      if (outcome.kind === "rejected") options.onRejected?.(outcome.reason);
      return null;
    }
    const idToken = outcome.session.tokens.idToken;
    cached = {
      idToken,
      askedAtMs,
      lifeMs: tokenLifeMs(idTokenClaims(idToken), ID_TOKEN_LONGEST_SECONDS),
      refreshToken: outcome.session.refreshToken,
      refused: false,
    };
    return idToken;
  }

  /** Whether the cached token has more than `marginMs` of its life left. */
  function hasLeft(token: Cached, marginMs: number): boolean {
    const ageMs = now() - token.askedAtMs;
    return ageMs >= 0 && token.lifeMs - ageMs > marginMs;
  }

  return {
    async current(asked) {
      const stored = await options.store.read();
      if (!stored) {
        cached = null;
        return null;
      }
      const margin = Math.max(REFRESH_MARGIN_MS, asked?.minRemainingMs ?? 0);
      if (
        cached &&
        !cached.refused &&
        cached.refreshToken === stored.refreshToken &&
        hasLeft(cached, margin)
      ) {
        return cached.idToken;
      }
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },

    refused(token) {
      if (cached?.idToken !== token || cached.refused) return;
      const at = now();
      if (refusedAtMs !== null) {
        const sinceMs = at - refusedAtMs;
        // A negative time means that the clock went back, and counts as over.
        if (sinceMs >= 0 && sinceMs < REFUSAL_INTERVAL_MS) return;
      }
      refusedAtMs = at;
      cached = { ...cached, refused: true };
    },
  };
}

/**
 * Wrap a channel's `fetch` so every request to the data plane carries the ID
 * token.
 *
 * Only URLs under `channelUrl` get it. The same `fetch` also downloads from
 * presigned S3 and CloudFront URLs, and a bearer credential has no business in
 * a request to either.
 *
 * A 401 goes back to the caller unchanged, after the token source hears of it.
 */
export function withUserToken(
  fetchImpl: typeof globalThis.fetch,
  channelUrl: string,
  tokens: CloudTokenSource,
): typeof globalThis.fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(channelUrl)) return fetchImpl(input, init);
    const token = await tokens.current();
    if (!token) throw new SignedOutError();
    // `init.headers` replaces a Request's own headers outright, so start from
    // the Request's and lay `init`'s over them, as `fetch` itself would.
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    headers.set(USER_TOKEN_HEADER, token);
    const response = await fetchImpl(input, { ...init, headers });
    if (response.status === 401) tokens.refused(token);
    return response;
  };
}
