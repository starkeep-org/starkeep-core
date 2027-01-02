/**
 * The session endpoints an app mounts to get refresh, sign-out, a signed-in
 * probe and a bearer token. The app supplies the *page*; the platform supplies
 * these, because cookie names, flags and path scoping are platform concerns and
 * an app that reimplements them can only get them wrong.
 *
 * Sign-in is not here. A person signs in on the managed login page, which the
 * platform's `/auth/start` route sends the browser to, and the platform's
 * `/auth/callback` sets the cookies. App code never receives a password: a
 * cloud app is untrusted code, and a password it held would sign in to every
 * other app and, for an admin, to the deployment itself.
 */
import type { MinimalRequest } from "../data-proxy.js";
import {
  SessionUnknownError,
  clearCookies,
  cookiePath,
  mintOrUnknown,
  poolConfig,
  readCookie,
  refreshSession,
  requestHostMode,
  sessionCookieName,
  signOutAddress,
  tokenCookie,
  unsafeNamedPerson,
} from "./session.js";
import { readAppAccess, registerBrowserKey } from "../browser-keys.js";
import { SESSION_UNKNOWN } from "../session-unknown.js";

export interface SessionRouteOptions {
  appId: string;
}

type RouteContext = { params: Promise<{ action?: string[] }> };

const VIEWER_HOST_HEADER = "x-starkeep-viewer-host";

function json(body: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Refuse a state-changing request that a third-party page initiated. The
 * cookies are `SameSite=Lax`, so a cross-site POST does not carry them in the
 * first place; this closes the same door from the other side and costs
 * nothing. A missing `Origin` is allowed — non-browser callers (curl, the e2e
 * suite) send none, and they are not the CSRF threat.
 */
function crossOrigin(req: MinimalRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  let sent: string;
  try {
    sent = new URL(origin).origin;
  } catch {
    return true;
  }
  try {
    if (sent === new URL(req.url).origin) return false;
  } catch {
    return true;
  }

  // Behind the platform's CloudFront distribution, the request the Lambda sees
  // is not the request the browser made: CloudFront forwards every viewer
  // header except Host, so `Origin` names the domain the person is on while
  // `req.url` names the origin server. Comparing only those two refuses every
  // real browser sign-in and lets curl through — the exact inverse of what a
  // CSRF check is for, and invisible to any caller that sends no Origin.
  //
  // STARKEEP_API_GATEWAY_URL is the browser-facing base the platform injects at
  // install time (the distribution, falling back to the raw gateway). It is the
  // one value that knows what "same origin" means for this deployment; the app
  // cannot infer it from the request.
  //
  // A deployment with a custom domain answers on two hosts, and the baked base
  // names only one. The distribution's viewer-request function copies the
  // viewer's Host into x-starkeep-viewer-host, overwriting anything the viewer
  // sent, so the header names the host the browser is on. A browser cannot set
  // the header on a direct gateway request either: the gateway's CORS
  // allowHeaders omits it.
  const viewerHost = req.headers.get(VIEWER_HOST_HEADER)?.toLowerCase();
  if (viewerHost) {
    try {
      if (sent === new URL(`https://${viewerHost}`).origin) return false;
    } catch {
      // A malformed header grants no exemption.
    }
  }
  const publicBase = process.env.STARKEEP_API_GATEWAY_URL;
  if (publicBase) {
    try {
      if (sent === new URL(publicBase).origin) return false;
    } catch {
      // A malformed configured base grants no exemption.
    }
  }
  return true;
}

export function createSessionRoutes(opts: SessionRouteOptions): {
  POST: (req: MinimalRequest, ctx: RouteContext) => Promise<Response>;
  GET: (req: MinimalRequest, ctx: RouteContext) => Promise<Response>;
} {
  const { appId } = opts;

  /**
   * The gateway authorizer cannot set cookies, so an expired `sk_token` gets a
   * bare 401 with no way to recover in-band. This route is the recovery: it is
   * left public at the gateway and authenticates on `sk_session` in app code.
   */
  async function refresh(req: MinimalRequest): Promise<Response> {
    const cfg = poolConfig();
    if (!cfg) return json({ error: "This deployment has no user pool configured" }, 503);

    const mode = requestHostMode(req);
    const refreshToken = readCookie(req, sessionCookieName(mode));
    if (!refreshToken) return json({ error: "Not authenticated" }, 401);

    const minted = await refreshSession(cfg, refreshToken);
    // The refresh token is spent. Clear both cookies so the browser stops
    // presenting a credential that will keep failing.
    if (!minted) return json({ error: "Session expired" }, 401, clearCookies(appId, mode));

    return json({ signedIn: true, email: minted.claims.email }, 200, [
      tokenCookie(appId, minted.token, minted.expiresIn, mode),
    ]);
  }

  /**
   * Clears the browser's copy, and names the platform's sign-out page for the
   * page to visit next. That page ends the managed login session too; without
   * it the next "Sign in" would skip the password. Neither revokes the refresh
   * token — AdminUserGlobalSignOut is the tool for that, and it is an operator
   * action rather than something a page should be able to trigger.
   *
   * The offline copy names its member, `{ userId }`. The session of another
   * member, who signed in to the app in another tab, stays and gets a 409.
   */
  async function signOut(req: MinimalRequest): Promise<Response> {
    let userId: unknown;
    try {
      userId = (JSON.parse(await req.text()) as { userId?: unknown } | null)?.userId;
    } catch {
      // A page that names no member sends no body.
    }
    if (typeof userId === "string") {
      let cookies: string[] = [];
      let signedIn: string | null;
      try {
        const minted = await mintOrUnknown(req, appId);
        signedIn = minted?.claims.sub ?? null;
        if (minted?.setCookie) cookies = [minted.setCookie];
      } catch (error) {
        if (!(error instanceof SessionUnknownError)) throw error;
        // A sign-out needs no sign-in service. The unchecked name can only refuse it.
        signedIn = unsafeNamedPerson(req);
      }
      if (signedIn !== null && signedIn !== userId) {
        return json({ error: "Another account is signed in" }, 409, cookies);
      }
    }
    return json(
      { signedIn: false, signOutUrl: signOutAddress(appId) },
      200,
      clearCookies(appId, requestHostMode(req)),
    );
  }

  /**
   * Whether a member is signed in. The member's id names the browser's
   * offline copy (STA-95). With `?include=access`, the answer adds the app's
   * installed `grants` and `labelKeys`, as the platform enforces them, which
   * the copy checks its common-record writes against. Only the copy asks,
   * because the platform answers them on a request of its own.
   */
  async function probe(req: MinimalRequest): Promise<Response> {
    const minted = await mintOrUnknown(req, appId);
    if (!minted) return json({ signedIn: false });
    const access =
      new URL(req.url, "http://probe.invalid").searchParams.get("include") === "access"
        ? await readAppAccess(appId, { userToken: minted.token })
        : null;
    return json(
      {
        signedIn: true,
        email: minted.claims.email,
        userId: minted.claims.sub,
        ...(access ? { grants: access.grants, labelKeys: access.labelKeys } : {}),
      },
      200,
      minted.setCookie ? [minted.setCookie] : [],
    );
  }

  /**
   * An access token for the one call a cookie cannot serve: Photos posts to
   * `/api/resize` directly on the gateway, where the route is JWT-gated and
   * the browser must present a bearer token. What this hands out is good for
   * an hour; the refresh token stays server-side.
   */
  async function token(req: MinimalRequest): Promise<Response> {
    const minted = await mintOrUnknown(req, appId);
    if (!minted) return json({ error: "Not authenticated" }, 401);
    const remaining = Math.max(0, minted.claims.exp - Math.floor(Date.now() / 1000));
    return json(
      { accessToken: minted.token, expiresIn: remaining },
      200,
      minted.setCookie ? [minted.setCookie] : [],
    );
  }

  /**
   * Registers the key a browser's offline copy of the app signs its sync
   * exchanges with (STA-95), for the signed-in member. The body is
   * `{ publicKey, userId }`: a base64 SubjectPublicKeyInfo, and the member
   * whose copy the key signs for. A copy works with the session of its own
   * person alone, so a session of another member gets a 409. A page built with
   * an earlier release names no member. The page cannot read its own
   * `HttpOnly` token, so the route forwards the key under the app's signature
   * and the member's token.
   */
  async function browserKey(req: MinimalRequest): Promise<Response> {
    let publicKey: unknown;
    let userId: unknown;
    try {
      const body = JSON.parse(await req.text()) as { publicKey?: unknown; userId?: unknown } | null;
      publicKey = body?.publicKey;
      userId = body?.userId;
    } catch {
      return json({ error: "Body is not valid JSON" }, 400);
    }
    if (typeof publicKey !== "string") return json({ error: "publicKey is required" }, 400);
    const minted = await mintOrUnknown(req, appId);
    if (!minted) return json({ error: "Not authenticated" }, 401);
    const cookies = minted.setCookie ? [minted.setCookie] : [];
    if (userId !== undefined && userId !== minted.claims.sub) {
      return json({ error: "Another account is signed in" }, 409, cookies);
    }
    const result = await registerBrowserKey(appId, { userToken: minted.token, publicKey });
    if (result.ok) return json({ keyId: result.keyId }, 200, cookies);
    // The session is good, so a 401 of the platform names a fault between the two servers.
    return result.status === 401
      ? json({ error: result.error, code: SESSION_UNKNOWN }, 503, cookies)
      : json({ error: result.error }, result.status, cookies);
  }

  /** A 503 without a cookie when the user pool is silent. The page tries again. */
  async function answering(answer: Promise<Response>): Promise<Response> {
    return answer.catch((error: unknown) => {
      if (!(error instanceof SessionUnknownError)) throw error;
      const body = { error: "The sign-in service did not answer. Try again." };
      return json({ ...body, code: SESSION_UNKNOWN }, 503);
    });
  }

  async function action(ctx: RouteContext): Promise<string> {
    return ((await ctx.params).action ?? []).join("/");
  }

  return {
    async POST(req, ctx) {
      if (crossOrigin(req)) return json({ error: "Cross-origin request refused" }, 403);
      switch (await action(ctx)) {
        case "refresh":
          return answering(refresh(req));
        case "sign-out":
          return signOut(req);
        case "browser-key":
          return answering(browserKey(req));
        default:
          return json({ error: "Unknown session action" }, 404);
      }
    },
    async GET(req, ctx) {
      switch (await action(ctx)) {
        case "":
          return answering(probe(req));
        case "token":
          return answering(token(req));
        default:
          return json({ error: "Unknown session action" }, 404);
      }
    },
  };
}

export { cookiePath };
