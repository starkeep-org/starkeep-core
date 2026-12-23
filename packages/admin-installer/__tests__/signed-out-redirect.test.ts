/**
 * The CloudFront viewer-request redirect.
 *
 * It enforces nothing — the API Gateway origin stays directly reachable and
 * anyone who wants to skip this can. What it buys is that a crawler, a
 * scanner, or a signed-out person clicking a bookmark does not spend a Lambda
 * invocation to be told to sign in. Against an account concurrency limit of
 * ten, that is the difference between a slow page and five 503s.
 *
 * The exclusions are the part worth testing, because each one is a way to
 * break something real rather than a preference. So is the pair of cases where
 * the function answers for the route table: which cookie decides a redirect,
 * and which spelling of the app root reaches the public route. The function
 * source is the string edge-functions.ts builds for the program, evaluated
 * here, so what runs in these assertions is the string that gets deployed — a
 * hand-copied duplicate would pass while the deployed one was broken. These
 * cases run on a deployment with no own addresses; edge-router.test.ts covers
 * the host rules.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { edgeRouterFunctionCode } from "../src/builtin-programs/edge-functions";
import {
  cfRequest,
  isResponse,
  loadFunction,
  type CfRequest,
  type CfResponse,
  type CfResult,
  type CfValue,
} from "./helpers/cf-function";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type CfHeader = CfValue;

const handler = loadFunction(
  edgeRouterFunctionCode({ own: [], shared: [], moved: {} }, { ownAddressDomain: "" }),
);

function req(
  uri: string,
  opts: { dest?: string; session?: string; token?: string; cookieHeader?: string } = {},
): CfRequest {
  // The two cookies are set independently on purpose: `sk_session` outlives
  // `sk_token` by weeks, so "session but no token" is the state every
  // signed-in browser reaches about an hour after its last page load.
  const cookies: Record<string, string> = {};
  if (opts.session) cookies["sk_session"] = opts.session;
  if (opts.token) cookies["sk_token"] = opts.token;
  // A Cookie *header* only for the regression test below, which asserts that
  // the header is not what the function consults. Real CloudFront never sends one.
  return cfRequest(uri, {
    dest: opts.dest,
    cookies,
    headers: opts.cookieHeader ? { cookie: opts.cookieHeader } : {},
  });
}

function isRedirect(result: CfResult): result is CfResponse {
  return isResponse(result);
}

describe("redirects", () => {
  it("an anonymous document load of an app page", async () => {
    const res = await handler({ request: req("/apps/notes/browse", { dest: "document" }) });
    expect(isRedirect(res)).toBe(true);
    expect((res as CfResponse).statusCode).toBe(302);
    expect((res as CfResponse).headers!.location.value).toBe("/apps/notes/sign-in");
  });

  it("to the right app's sign-in page", async () => {
    const res = await handler({ request: req("/apps/photos/", { dest: "document" }) });
    expect((res as CfResponse).headers!.location.value).toBe("/apps/photos/sign-in");
  });

  it("a viewer holding only the long-lived session cookie", async () => {
    // The dead end this replaced. `sk_session` lasts weeks and `sk_token`
    // about an hour, so every signed-in browser reaches this state; passing it
    // through handed it the gateway authorizer's `{"message":"Forbidden"}`,
    // with the one route that could have recovered it — /api/session/refresh —
    // reachable only from an app shell that never loaded.
    const r = req("/apps/photos/browse", { dest: "document", session: "refresh-token" });
    const res = await handler({ request: r });
    expect(isRedirect(res)).toBe(true);
    expect((res as CfResponse).headers!.location.value).toBe("/apps/photos/sign-in");
  });

  it("with no-store, because the answer depends on a cookie", async () => {
    const res = await handler({ request: req("/apps/notes/browse", { dest: "document" }) });
    expect((res as CfResponse).headers!["cache-control"].value).toBe("no-store");
  });
});

describe("passes through", () => {
  it("a Cookie header is not what it consults — CloudFront never sends one", async () => {
    // The bug this file missed, pinned so it cannot come back. A viewer-request
    // function receives cookies only in `request.cookies`; reading
    // `headers.cookie` finds nothing for everyone, so every document navigation
    // redirects and a signed-in person can never load the app at all.
    const r = req("/apps/notes/browse", { dest: "document", cookieHeader: "sk_token=abc" });
    expect(isRedirect(await handler({ request: r }))).toBe(true);
  });

  it("a viewer holding the token the gateway authorizer verifies", async () => {
    const r = req("/apps/notes/browse", { dest: "document", token: "abc" });
    expect(await handler({ request: r })).toBe(r);
  });

  it("the sign-in page itself, or the redirect would loop", async () => {
    const r = req("/apps/notes/sign-in", { dest: "document" });
    expect(await handler({ request: r })).toBe(r);
  });

  it("the reserved data plane — a device signs these and holds no cookie", async () => {
    // Not a preference. A signed-in handset presents its device token and no
    // cookie at all, so redirecting these would break device sync outright.
    for (const sub of [
      "data/records",
      "files/x",
      "sync/exchange",
      "app-data/db/projects",
      "health",
    ]) {
      const r = req(`/apps/photos/${sub}`, { dest: "document" });
      expect(await handler({ request: r }), sub).toBe(r);
    }
  });

  it("the runtime config, which sign-in needs before it can render", async () => {
    const r = req("/apps/notes/starkeep-runtime-config", { dest: "document" });
    expect(await handler({ request: r })).toBe(r);
  });

  it("an app's public-share viewer, which a visitor opens with a link and no session", async () => {
    const r = req("/apps/photos/p/abcdefghijklmnopqrstuv", { dest: "document" });
    expect(await handler({ request: r })).toBe(r);
  });

  it("only the viewer's own prefix, not a page that merely starts with p", async () => {
    const res = await handler({ request: req("/apps/photos/people", { dest: "document" }) });
    expect(isRedirect(res)).toBe(true);
  });

  it("an XHR, which must get the origin's 401 rather than an HTML page", async () => {
    // An expired data call handed a sign-in page parses it as a corrupt
    // response instead of as "you are signed out".
    for (const dest of ["empty", "script", "style", "image", undefined]) {
      const r = req("/apps/notes/api/local-data/x", dest ? { dest } : {});
      expect(await handler({ request: r }), String(dest)).toBe(r);
    }
  });

  it("anything outside /apps/<appId>", async () => {
    for (const uri of [
      "/",
      "/health",
      "/common-data/image/ab/hash",
      "/apps",
      "/public-shares/x/items",
      "/public-shares/x/file/notes.md",
    ]) {
      const r = req(uri, { dest: "document" });
      expect(await handler({ request: r }), uri).toBe(r);
    }
  });

  it("a static chunk, which this behavior is not attached to anyway", async () => {
    // Belt and braces: the function is associated only with the default cache
    // behavior, never with /apps/*/_immutable/*, which forwards no cookies
    // and must keep its cache. If it were ever attached there, this case says
    // what should happen.
    const r = req("/apps/notes/_immutable/chunks/main.js", { dest: "script" });
    expect(await handler({ request: r })).toBe(r);
  });
});

describe("the app root, which the route table can spell only one way", () => {
  // `publicPaths: ["/"]` becomes `ANY /apps/<appId>`: API Gateway v2 refuses a
  // route key with a trailing slash ("Part of the given route key path is
  // empty"), and it does not treat `/apps/<appId>/` as a match for the bare
  // key either. The trailing-slash form therefore fell through to the
  // session-gated `ANY /apps/<appId>/{proxy+}`, so the app root the manifest
  // declared public answered 403 — including to admin-web's own "Open" link,
  // which builds exactly that URL.
  it("rewrites the trailing-slash form to the key the gateway carries", async () => {
    const r = req("/apps/photos/", { dest: "document", token: "abc" });
    expect(await handler({ request: r })).toBe(r);
    expect(r.uri).toBe("/apps/photos");
  });

  it("rewrites it for a request that is not a navigation at all", async () => {
    // The gateway route is chosen by path, so the canonicalization cannot
    // depend on `sec-fetch-dest`. An anonymous XHR to the declared-public root
    // must reach the public route too.
    const r = req("/apps/photos/");
    expect(await handler({ request: r })).toBe(r);
    expect(r.uri).toBe("/apps/photos");
  });

  it("leaves the bare form alone", async () => {
    const r = req("/apps/photos", { dest: "document", token: "abc" });
    expect(await handler({ request: r })).toBe(r);
    expect(r.uri).toBe("/apps/photos");
  });

  it("redirects the trailing-slash form to sign-in when there is no token", async () => {
    const res = await handler({ request: req("/apps/photos/", { dest: "document" }) });
    expect((res as CfResponse).headers!.location.value).toBe("/apps/photos/sign-in");
  });

  it("canonicalizes nothing deeper, where an app may own the trailing slash", async () => {
    // Next's `trailingSlash: true` redirects /x to /x/. Stripping it here
    // would fight that redirect and loop, and it buys nothing: every deeper
    // path already resolves to the same gated `{proxy+}` route either way.
    const r = req("/apps/photos/albums/", { dest: "document", token: "abc" });
    expect(await handler({ request: r })).toBe(r);
    expect(r.uri).toBe("/apps/photos/albums/");
  });
});

describe("wiring", () => {
  it("is attached to the default behavior only", async () => {
    const program = readFileSync(
      resolve(PKG_DIR, "src", "builtin-programs", "cloud-data-server-program.ts"),
      "utf-8",
    );
    // `common-data/*` and `/sites/*` run their own functions, so count this
    // function's ARN rather than every association.
    const associations = program.match(/signedOutRedirect\.arn/g) ?? [];
    expect(
      associations,
      "the static-asset behavior forwards no cookies and must keep its cache",
    ).toHaveLength(1);
    const defaultBlock = program.slice(program.indexOf("defaultCacheBehavior:"));
    expect(defaultBlock).toContain("signedOutRedirect.arn");
  });
});

describe("the viewer's host", () => {
  // A deployment with a custom domain answers on two names, and the origin
  // never sees Host. The broker reads this copy to finish a sign-in on the
  // name it began on, whose cookies the sign-in set.
  const withHost = (uri: string, host: string, extra: Record<string, CfHeader> = {}) => {
    const r = req(uri, { dest: "document", token: "abc" });
    r.headers.host = { value: host };
    Object.assign(r.headers, extra);
    return r;
  };

  it("reaches the sign-in routes, which return before any app-surface check", async () => {
    const r = withHost("/auth/start", "photos.example.com");
    expect(await handler({ request: r })).toBe(r);
    expect(r.headers["x-starkeep-viewer-host"]!.value).toBe("photos.example.com");
  });

  it("reaches an app page and the reserved data plane", async () => {
    for (const uri of ["/apps/photos/browse", "/apps/photos/data/records"]) {
      const r = withHost(uri, "d1.cloudfront.net");
      await handler({ request: r });
      expect(r.headers["x-starkeep-viewer-host"]!.value, uri).toBe("d1.cloudfront.net");
    }
  });

  it("overwrites a value the viewer sent", async () => {
    const r = withHost("/auth/callback", "d1.cloudfront.net", {
      "x-starkeep-viewer-host": { value: "evil.example.com" },
    });
    await handler({ request: r });
    expect(r.headers["x-starkeep-viewer-host"]!.value).toBe("d1.cloudfront.net");
  });
});
