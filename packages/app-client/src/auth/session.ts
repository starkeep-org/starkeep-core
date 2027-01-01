/**
 * A cloud app session at request time: verify `sk_token`, and re-mint it from
 * `sk_session` as it nears expiry. The cookies themselves are `cookies.ts`,
 * which the broker shares.
 */
import { getRuntimeConfig } from "../runtime-config.js";
import type { MinimalRequest } from "../data-proxy.js";
import type { PoolConfig } from "./cognito.js";
import { isPoolRefusal, refreshTokens } from "./cognito.js";
import { judgeIdToken, unsafeDecodeExp, unsafeDecodeSub, type VerifiedClaims } from "./verify.js";
import {
  HOST_MODE_HEADER,
  hostModeOf,
  parseCookieHeader,
  sessionCookieName,
  tokenCookie,
  tokenCookieName,
  type HostMode,
} from "./cookies.js";

export {
  SESSION_COOKIE,
  TOKEN_COOKIE,
  SESSION_MAX_AGE_S,
  HOST_MODE_HEADER,
  OWN_HOST_COOKIE_PREFIX,
  type CookieOptions,
  type HostMode,
  hostModeOf,
  sessionCookieName,
  tokenCookieName,
  appMountPath,
  cookiePath,
  parseCookieHeader,
  setCookie,
  clearCookies,
  sessionCookie,
  tokenCookie,
  signInAddress,
  signOutAddress,
  SIGN_IN_START_PATH,
  SIGN_OUT_PATH,
} from "./cookies.js";

// Re-mint this far ahead of `exp`, so a token accepted by the middleware is
// not rejected by the gateway a moment later.
const REMINT_WINDOW_S = 60;

export function readCookie(req: MinimalRequest, name: string): string | null {
  return parseCookieHeader(req.headers.get("cookie"))[name] ?? null;
}

/**
 * The mode of the host the request arrived on, from the platform edge's
 * header. A request with no header, as on the local surface, is `shared`.
 */
export function requestHostMode(req: MinimalRequest): HostMode {
  return hostModeOf(req.headers.get(HOST_MODE_HEADER));
}

/**
 * Pool configuration for the running app. The platform injects these into the
 * handler's env; an app never supplies them.
 */
export function poolConfig(): PoolConfig | null {
  const cfg = getRuntimeConfig();
  if (!cfg.region || !cfg.userPoolId || !cfg.userPoolClientId) return null;
  return {
    region: cfg.region,
    userPoolId: cfg.userPoolId,
    userPoolClientId: cfg.userPoolClientId,
  };
}

export interface MintedToken {
  token: string;
  claims: VerifiedClaims;
  /** Present when the token was re-minted and the cookie must be rewritten. */
  setCookie?: string;
}

/**
 * The user pool did not answer, so nobody knows whether the session goes on. An offline
 * copy deletes other people's entries when a session ended, so no route may call this an
 * ended session.
 */
export class SessionUnknownError extends Error {}

/**
 * Resolve the caller's ID token, re-minting it if needed, and report the
 * `Set-Cookie` the caller must echo when a re-mint happened.
 */
export async function mintIdToken(req: MinimalRequest, appId: string): Promise<MintedToken | null> {
  return mintOrUnknown(req, appId).catch(nullWhenUnknown);
}

/** As {@link mintIdToken}, and throws {@link SessionUnknownError} when the pool is silent. */
export async function mintOrUnknown(
  req: MinimalRequest,
  appId: string,
): Promise<MintedToken | null> {
  const minted = await resolveIdToken(req);
  if (!minted) return null;
  if (!minted.reminted) return { token: minted.token, claims: minted.claims };
  return {
    token: minted.token,
    claims: minted.claims,
    setCookie: tokenCookie(appId, minted.token, minted.expiresIn, requestHostMode(req)),
  };
}

/**
 * Whether a valid end user is behind this request. Callers that only need the
 * verdict use this; it takes no `appId` because it writes no cookie, so a
 * refresh performed here is paid for again on the next request. Route handlers
 * that can set headers should use {@link mintIdToken} instead.
 */
export async function requireSession(req: MinimalRequest): Promise<VerifiedClaims | null> {
  return (await resolveIdToken(req).catch(nullWhenUnknown))?.claims ?? null;
}

/**
 * The person whom the request's token names, unchecked. Use it only to refuse a request,
 * while the pool is silent.
 */
export function unsafeNamedPerson(req: MinimalRequest): string | null {
  const token = readCookie(req, tokenCookieName(requestHostMode(req)));
  return token ? unsafeDecodeSub(token) : null;
}

function nullWhenUnknown(error: unknown): null {
  if (error instanceof SessionUnknownError) return null;
  throw error;
}

/**
 * The common path: verify `sk_token` locally against the pool's JWKS. Only
 * when it is missing, invalid, or within a minute of expiry does this cost a
 * Cognito round trip — minting per request would put one on every data call
 * and spend the account's shared user-pool authentication quota.
 */
async function resolveIdToken(req: MinimalRequest): Promise<{
  token: string;
  claims: VerifiedClaims;
  reminted: boolean;
  expiresIn: number;
} | null> {
  const cfg = poolConfig();
  if (!cfg) return null;

  // Only the names that fit the host. On an own host, a plain `sk_token` can
  // only be a cookie another app's page planted on the parent domain.
  const mode = requestHostMode(req);
  const existing = readCookie(req, tokenCookieName(mode));
  if (existing) {
    const exp = unsafeDecodeExp(existing);
    const stillFresh = exp !== null && exp - REMINT_WINDOW_S > Date.now() / 1000;
    if (stillFresh) {
      // Without the pool's keys, the new token below needs them too and settles it.
      const claims = await judgeIdToken(existing, cfg).catch(() => null);
      if (claims) return { token: existing, claims, reminted: false, expiresIn: 0 };
    }
  }

  const refresh = readCookie(req, sessionCookieName(mode));
  if (!refresh) return null;
  const minted = await refreshSession(cfg, refresh);
  return minted && { ...minted, reminted: true };
}

/**
 * A new ID token for a session, or null for a session that ended. Throws
 * {@link SessionUnknownError} when the pool is silent.
 */
export async function refreshSession(
  cfg: PoolConfig,
  refreshToken: string,
): Promise<{ token: string; claims: VerifiedClaims; expiresIn: number } | null> {
  try {
    const { idToken, expiresIn } = await refreshTokens(cfg, refreshToken);
    const claims = await judgeIdToken(idToken, cfg);
    return claims && { token: idToken, claims, expiresIn };
  } catch (error) {
    // An expired or revoked refresh token is an ordinary signed-out state,
    // not an error the caller should have to handle.
    if (isPoolRefusal(error)) return null;
    throw new SessionUnknownError("The user pool did not answer", { cause: error });
  }
}
