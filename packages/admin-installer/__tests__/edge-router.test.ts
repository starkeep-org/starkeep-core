/**
 * The edge's host rules for apps on their own addresses (STA-95).
 *
 * A browser isolates storage and scopes cookies by host, so the host an app's
 * script runs on decides what that script reaches. These tests run the
 * deployed function sources (edge-functions.ts) with the address map they carry.
 * The deployment's domain is `cloud.example.com`; "dice" has its own address
 * and "photos" is installed on the shared one.
 */
import { describe, expect, it } from "vitest";
import {
  ADDRESS_LENGTH_LIMIT,
  ADDRESS_MAP_MARKER,
  FETCH_CONTEXT_HEADER,
  HOST_MODE_HEADER,
  VIEWER_HOST_HEADER,
  addressMapLine,
  MAP_VERSION_PATHS,
  addressMapVersion,
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  mainAddressOnlyFunctionCode,
  ownAddressOf,
  sitePathsFunctionCode,
  type AddressMap,
} from "../src/builtin-programs/edge-functions";
import { buildAddressMap } from "../src/edge-address-map";
import { parseCookieHeader } from "../../app-client/src/auth/cookies";
import {
  cookieCases,
  edgeCookies,
  originCookies,
  type CookieValues,
} from "../../app-client/__tests__/cookie-cases";
import {
  cfRequest,
  costPerCharacter,
  loadFunction,
  outcome,
  type CfRequest,
  type CfResponse,
} from "./helpers/cf-function";
import {
  ENCODED_OVER_AND_OVER,
  holdsStepUp,
  LONG_NAMES,
  ORDINARY_NAMES,
  randomPaths,
  REFUSED_NAMES,
  STEP_UPS,
  STEP_UPS_BEHIND_A_BROKEN_LETTER,
} from "./helpers/step-up-addresses";

const DOMAIN = "cloud.example.com";
const DICE = "dice.cloud.example.com";
const CF_NAME = "d111.cloudfront.net";
const MAP: AddressMap = { own: ["dice"], shared: ["photos"], moved: {} };
const opts = { ownAddressDomain: DOMAIN };

const kvsIds: string[] = [];
const router = loadFunction(edgeRouterFunctionCode(MAP, opts), {}, kvsIds);
const assets = loadFunction(appAssetHostFunctionCode(MAP, opts));
const mainOnly = loadFunction(mainAddressOnlyFunctionCode(opts));
const sites = loadFunction(sitePathsFunctionCode(opts));

const navigate = { dest: "document", mode: "navigate", site: "none" };

describe("the map's version at the edge (STA-409, assumption 9)", () => {
  const body = (res: unknown) =>
    JSON.parse((res as { body: { data: string } }).body.data) as { map?: string };

  it("answers the map's version on the router's address route and on the build-file function's path", async () => {
    const version = addressMapVersion(MAP);
    expect(version).toMatch(/^[0-9a-f]{1,8}$/);
    for (const host of [CF_NAME, DOMAIN]) {
      const res = await router({
        request: cfRequest(MAP_VERSION_PATHS.router, { host, dest: "empty", mode: "cors" }),
      });
      expect(outcome(res as CfResponse)).toBe(200);
      expect(body(res).map).toBe(version);
    }
    const res = (await assets({
      request: cfRequest(MAP_VERSION_PATHS.assets, { host: CF_NAME }),
    })) as CfResponse;
    expect(outcome(res)).toBe(200);
    expect(res.headers!["cache-control"]!.value).toBe("no-store");
    expect(body(res).map).toBe(version);
  });

  it("changes with every change of the map", () => {
    const maps: AddressMap[] = [
      MAP,
      { ...MAP, own: [] },
      { ...MAP, shared: ["notes", "photos"] },
      { ...MAP, moved: { dice: 1_766_000_000 } },
      { ...MAP, moved: { dice: 1_766_000_001 } },
      { own: [], shared: [], moved: {} },
    ];
    expect(new Set(maps.map(addressMapVersion)).size).toBe(maps.length);
  });
});

describe("the address map (STA-409)", () => {
  it("names an app's own address under the deployment's domain", () => {
    expect(ownAddressOf("dice", DOMAIN)).toBe(DICE);
  });

  it("is the first line of both functions, and neither reads a key value store", () => {
    const line = 'var OWN=",dice,",SHARED=",photos,",MOVED={};';
    expect(addressMapLine(MAP)).toBe(line);
    for (const code of [edgeRouterFunctionCode(MAP, opts), appAssetHostFunctionCode(MAP, opts)]) {
      expect(code.split("\n")[0]).toBe(line);
      expect(code.startsWith(ADDRESS_MAP_MARKER)).toBe(true);
      expect(code).not.toMatch(/cloudfront'|kvs/);
    }
    expect(kvsIds).toEqual([]);
  });

  it("refuses an id, a move or a domain that could break out of the source", () => {
    expect(() => edgeRouterFunctionCode({ ...MAP, own: ['x"; evil'] }, opts)).toThrow();
    expect(() => edgeRouterFunctionCode({ ...MAP, shared: ["a,b"] }, opts)).toThrow();
    expect(() => edgeRouterFunctionCode({ ...MAP, moved: { dice: 1.5 } }, opts)).toThrow();
    expect(() => edgeRouterFunctionCode(MAP, { ownAddressDomain: 'a"b' })).toThrow();
  });

  it("matches no part of a listed id, and no id from a request with a comma", async () => {
    const map: AddressMap = { own: ["dice-pro"], shared: [], moved: {} };
    const fn = loadFunction(edgeRouterFunctionCode(map, opts));
    for (const [host, path] of [
      [DICE, "/apps/dice/"],
      ["pro.cloud.example.com", "/apps/pro/"],
      ["dice-pro,x.cloud.example.com", "/apps/dice-pro,x/"],
    ]) {
      const r = cfRequest(path!, { host, ...navigate, cookies: { __Host_sk_token: "t" } });
      expect(outcome(await fn({ request: r })), host).toBe(404);
    }
    const main = cfRequest("/apps/dice/", {
      host: DOMAIN,
      ...navigate,
      cookies: { sk_token: "t" },
    });
    expect(outcome(await fn({ request: main }))).toBe("origin");
  });
});

describe("on the cloud's main address", () => {
  it("forwards a navigation to an own-address app there, path and query kept (ACCESS-235)", async () => {
    const res = await router({
      request: cfRequest("/apps/dice/scores", {
        host: DOMAIN,
        ...navigate,
        query: { week: "3", tag: ["a", "b"] },
      }),
    });
    expect(outcome(res)).toBe(301);
    expect((res as CfResponse).headers!.location!.value).toBe(
      `https://${DICE}/apps/dice/scores?week=3&tag=a&tag=b`,
    );
    expect((res as CfResponse).headers!["cache-control"]!.value).toBe("no-store");
  });

  it("forwards a frame's navigation too, so the app's script never runs on the shared origin", async () => {
    const res = await router({
      request: cfRequest("/apps/dice/", { host: DOMAIN, dest: "iframe", mode: "navigate" }),
    });
    expect(outcome(res)).toBe(301);
  });

  it("passes bearer-token traffic to the app's data paths, which phones and devices use", async () => {
    for (const path of ["/apps/dice/data/records", "/apps/dice/sync/exchange", "/apps/dice/mcp"]) {
      const r = cfRequest(path, { host: DOMAIN, method: "POST" });
      expect(outcome(await router({ request: r })), path).toBe("origin");
    }
  });

  it("keeps an app with no own address on the shared address", async () => {
    const r = cfRequest("/apps/photos/browse", {
      host: DOMAIN,
      ...navigate,
      cookies: { sk_token: "t" },
    });
    expect(await router({ request: r })).toBe(r);
    expect(r.headers[HOST_MODE_HEADER]!.value).toBe("shared");
  });

  it("forwards a navigation on the cloudfront.net name as well (ACCESS-246)", async () => {
    const res = await router({
      request: cfRequest("/apps/dice/scores", { host: CF_NAME, ...navigate }),
    });
    expect((res as CfResponse).headers!.location!.value).toBe(`https://${DICE}/apps/dice/scores`);
  });

  it("removes the cookies from an own-address app's requests there, so a shared-address page cannot use them (ACCESS-248)", async () => {
    for (const host of [DOMAIN, CF_NAME]) {
      for (const path of [
        "/apps/dice/api/scores",
        "/apps/d%69ce/api/scores",
        "/apps/dice/session/refresh",
      ]) {
        const r = cfRequest(path, {
          host,
          method: "POST",
          dest: "empty",
          mode: "cors",
          site: "same-origin",
          cookies: { sk_token: "t", sk_session: "s" },
        });
        expect(outcome(await router({ request: r })), `${host}${path}`).toBe("origin");
        expect(r.cookies, `${host}${path}`).toEqual({});
      }
    }
  });

  it("keeps a bearer token on an own-address app's requests there", async () => {
    const r = cfRequest("/apps/dice/data/records", {
      host: DOMAIN,
      headers: { authorization: "Bearer t" },
      cookies: { sk_token: "t" },
    });
    expect(outcome(await router({ request: r }))).toBe("origin");
    expect(r.headers.authorization!.value).toBe("Bearer t");
    expect(r.cookies).toEqual({});
  });

  it("passes a shared-address navigation whose sk_token arrives twice, as two paths can hold one each", async () => {
    const r = cfRequest("/apps/photos/", {
      host: DOMAIN,
      ...navigate,
      cookies: { sk_token: ["a", "b"] },
    });
    expect(outcome(await router({ request: r }))).toBe("origin");
  });

  it("keeps the cookies on a shared-address app's requests", async () => {
    const r = cfRequest("/apps/photos/api/albums", {
      host: DOMAIN,
      dest: "empty",
      cookies: { sk_token: "t" },
    });
    expect(outcome(await router({ request: r }))).toBe("origin");
    expect(r.cookies.sk_token!.value).toBe("t");
  });

  it("sends a sign-in for an own-address app to its own address, query kept (ACCESS-248)", async () => {
    for (const host of [DOMAIN, CF_NAME]) {
      const res = await router({
        request: cfRequest("/auth/start", {
          host,
          ...navigate,
          query: { app: "dice", return: "/apps/dice/scores" },
        }),
      });
      expect(outcome(res), host).toBe(301);
      expect((res as CfResponse).headers!.location!.value).toBe(
        `https://${DICE}/auth/start?app=dice&return=/apps/dice/scores`,
      );
    }
  });

  it("starts a sign-in for a shared-address app on the main address", async () => {
    const r = cfRequest("/auth/start", { host: DOMAIN, ...navigate, query: { app: "photos" } });
    expect(outcome(await router({ request: r }))).toBe("origin");
  });

  it("ignores a recorded address under another domain, as after a domain change", async () => {
    const stale = loadFunction(
      edgeRouterFunctionCode(
        buildAddressMap(
          [{ appId: "dice", ownAddress: "dice.old.example.com", movedAt: null }],
          DOMAIN,
        ),
        opts,
      ),
    );
    const r = cfRequest("/apps/dice/", { host: DOMAIN, ...navigate, cookies: { sk_token: "t" } });
    expect(outcome(await stale({ request: r }))).toBe("origin");
  });
});

describe("the cookies of a request, by the shared table of headers", () => {
  const values = (r: CfRequest): CookieValues =>
    Object.fromEntries(
      Object.entries(r.cookies).map(([n, c]) => [n, c.multiValue?.map((v) => v.value) ?? c.value]),
    );
  /** The `event.cookies` of the function behind the edge and the gateway. */
  async function delivered(uri: string, host: string, header: string, method = "GET") {
    const headers = { "x-starkeep-browser-key-id": "k" };
    const request = cfRequest(uri, { host, method, cookies: edgeCookies(header), headers });
    const moved = { go: Math.floor(Date.now() / 1000) - 60 };
    const map: AddressMap = { own: ["dice"], shared: ["go"], moved };
    const result = await loadFunction(edgeRouterFunctionCode(map, opts))({ request });
    expect(outcome(result)).toBe("origin");
    return originCookies(values(result as CfRequest)).join("; ");
  }
  const own = "__Host-sk_token";
  // CloudFront keeps the blanks in front of an "=". No browser stores such a name.
  const cases = (name: string) => cookieCases(name, "t").filter((c) => !/[ \t]=/.test(c.header));
  const OWN_CASES = cases(own);

  it("reach an app on its own address without a sign-in planted under a similar name, on every path (ACCESS-893)", async () => {
    for (const uri of ["/apps/dice/api/session/", "/apps/dice/sign-in", "/auth/complete"]) {
      for (const { label, header, reads } of OWN_CASES) {
        const arrived = await delivered(uri, DICE, header);
        expect(parseCookieHeader(arrived)[own] ?? null, `${uri}: ${label}`).toBe(
          reads?.replace(/^"(.*)"$/, "$1") ?? null,
        );
      }
    }
  });

  it("lose the planted sign-in on the drain's requests to an old own address too", async () => {
    const planted = `a=1; \u00e2\u0080\u0080${own}=other`;
    expect(await delivered("/apps/go/sync/exchange", `go.${DOMAIN}`, planted, "POST")).toBe("a=1");
  });

  it("keep the member's own sign-in beside a planted name", async () => {
    for (const c of ["\u00a0", "\u00c2\u00a0", "\u00e2\u0080\u0080", "\u00ef\u00bb\u00bf", "x"]) {
      const arrived = await delivered("/apps/dice/", DICE, `${own}=mine; a=1; ${c}${own}=other`);
      expect(arrived, JSON.stringify(c)).toBe(`${own}=mine; a=1`);
    }
  });

  it("lose a protected name with another character behind it, which an older reader may cut off", async () => {
    for (const c of [" ", "\t", "\u00a0", "\u00e2\u0080\u0080"]) {
      const arrived = await delivered("/apps/dice/", DICE, `a=1; ${own}${c}=other`);
      expect(arrived, JSON.stringify(c)).toBe("a=1");
    }
  });

  it("keep every cookie with another name on an own address, also one that arrives twice", async () => {
    const header = "Host-b=1; __Host-theme=dark; __host-c=2; a=1; a=2; sk_token=t; sk_token=u";
    expect(await delivered("/apps/dice/", DICE, header)).toBe(header);
  });

  it("stay as they are on the cloud's main address", async () => {
    const header = `\u00e2\u0080\u0080__Host-x=1; __Host-y=1; __Host-y=2; sk_token=t`;
    const request = cfRequest("/apps/photos/", { host: DOMAIN, cookies: edgeCookies(header) });
    const before = structuredClone(request.cookies);
    expect(((await router({ request })) as CfRequest).cookies).toEqual(before);
  });

  it("pass a navigation only with the name of its address", async () => {
    for (const [host, uri, rows] of [
      [DICE, "/apps/dice/scores", OWN_CASES],
      [DOMAIN, "/apps/photos/albums", cases("sk_token")],
    ] as const) {
      for (const { label, header, reads } of rows) {
        const request = cfRequest(uri, { host, ...navigate, cookies: edgeCookies(header) });
        expect(outcome(await router({ request })), `${uri}: ${label}`).toBe(
          reads === null ? 302 : "origin",
        );
      }
    }
  });
});

describe("on an app's own address (CLOUD-RUN-078)", () => {
  it("serves the app's pages, data paths and the sign-in routes", async () => {
    for (const [path, method] of [
      ["/apps/dice/scores", "GET"],
      ["/apps/dice/data/records", "POST"],
      ["/apps/dice/sign-in", "GET"],
      ["/auth/start", "GET"],
      ["/auth/callback", "GET"],
      ["/apps/dice/sync/exchange", "POST"],
    ] as const) {
      const r = cfRequest(path, { host: DICE, method, cookies: { "__Host-sk_token": "t" } });
      expect(outcome(await router({ request: r })), path).toBe("origin");
      expect(r.headers[HOST_MODE_HEADER]!.value, path).toBe("own");
    }
  });

  it("answers 404 for another app's pages, the root, common-data files and other platform paths", async () => {
    for (const path of [
      "/apps/photos/",
      "/apps/photos/data/records",
      "/",
      "/common-data/u/image/abc",
      "/public-shares/x/items",
      "/health",
      "/.well-known/oauth-protected-resource/apps/dice/mcp",
      "/apps/starkeep-drive/sync/state",
    ]) {
      const res = await router({ request: cfRequest(path, { host: DICE, ...navigate }) });
      expect(outcome(res), path).toBe(404);
      expect((res as CfResponse).headers!["cache-control"]!.value).toBe("no-store");
    }
  });

  it("answers 404 for Drive's exchange, which a browser copy reaches under its own app's mount", async () => {
    for (const method of ["POST", "GET"]) {
      const r = cfRequest("/apps/starkeep-drive/sync/exchange", { host: DICE, method });
      expect(outcome(await router({ request: r })), method).toBe(404);
    }
  });

  it("answers 404 on a name that no app owns, and on deeper names", async () => {
    for (const host of ["chess.cloud.example.com", "a.dice.cloud.example.com"]) {
      const res = await router({ request: cfRequest("/apps/chess/", { host, ...navigate }) });
      expect(outcome(res), host).toBe(404);
    }
  });

  it("forwards a navigation to a shared-address app's pages on its name to the main address (APP-LIFE-292)", async () => {
    const r = cfRequest("/apps/photos/album/7", {
      host: "photos.cloud.example.com",
      query: { sort: "new" },
      ...navigate,
    });
    const res = (await router({ request: r })) as CfResponse;
    expect(res.statusCode).toBe(301);
    expect(res.headers?.location?.value).toBe(
      "https://cloud.example.com/apps/photos/album/7?sort=new",
    );
  });

  it("answers 404 on a shared-address app's name for anything but a navigation to its pages", async () => {
    const host = "photos.cloud.example.com";
    for (const [uri, fetchHeaders] of [
      ["/apps/photos/data/rows", { dest: "empty", mode: "cors", site: "same-origin" }],
      ["/apps/dice/", navigate],
      ["/apps/photosx/", navigate],
      ["/", navigate],
      ["/auth/start", navigate],
    ] as const) {
      const res = await router({ request: cfRequest(uri, { host, ...fetchHeaders }) });
      expect(outcome(res), uri).toBe(404);
    }
  });

  it("answers 404 to a script's request with the cookies the member kept from the app's own address (APP-LIFE-292)", async () => {
    const res = await router({
      request: cfRequest("/apps/photos/own-address-check", {
        host: "photos.cloud.example.com",
        dest: "empty",
        mode: "cors",
        site: "same-origin",
        cookies: { "__Host-sk_token": "t", "__Host-sk_session": "s" },
      }),
    });
    expect(outcome(res)).toBe(404);
  });

  it("matches the host without regard to case", async () => {
    const r = cfRequest("/apps/dice/", {
      host: "Dice.Cloud.Example.com",
      cookies: { "__Host-sk_token": "t" },
    });
    expect(outcome(await router({ request: r }))).toBe("origin");
    expect(r.headers[VIEWER_HOST_HEADER]!.value).toBe(DICE);
  });

  it("sends a navigation with only a plain sk_token to sign-in, as another app's page could plant it", async () => {
    const res = await router({
      request: cfRequest("/apps/dice/scores", {
        host: DICE,
        ...navigate,
        cookies: { sk_token: "planted" },
      }),
    });
    expect(outcome(res)).toBe(302);
    expect((res as CfResponse).headers!.location!.value).toBe("/apps/dice/sign-in");
  });

  it("passes a navigation that holds __Host-sk_token", async () => {
    const r = cfRequest("/apps/dice/scores", {
      host: DICE,
      ...navigate,
      cookies: { "__Host-sk_token": "t" },
    });
    expect(await router({ request: r })).toBe(r);
  });

  it("treats every host as shared when the deployment has no own addresses", async () => {
    const none = loadFunction(edgeRouterFunctionCode(MAP, { ownAddressDomain: "" }));
    const r = cfRequest("/apps/dice/", { host: DICE, cookies: { sk_token: "t" } });
    expect(outcome(await none({ request: r }))).toBe("origin");
    expect(r.headers[HOST_MODE_HEADER]!.value).toBe("shared");
  });
});

describe("the headers the origin trusts", () => {
  it("overwrites the viewer's own values on every request", async () => {
    const r = cfRequest("/apps/photos/data/x", {
      host: DOMAIN,
      method: "POST",
      site: "same-site",
      mode: "cors",
      headers: {
        [VIEWER_HOST_HEADER]: "evil.example",
        [HOST_MODE_HEADER]: "own",
        [FETCH_CONTEXT_HEADER]: "same-origin same-origin GET",
      },
    });
    await router({ request: r });
    expect(r.headers[VIEWER_HOST_HEADER]!.value).toBe(DOMAIN);
    expect(r.headers[HOST_MODE_HEADER]!.value).toBe("shared");
    expect(r.headers[FETCH_CONTEXT_HEADER]!.value).toBe("same-site cors POST");
  });

  it("always sets the fetch context, which the session authorizer requires", async () => {
    const r = cfRequest("/auth/start", { host: DOMAIN });
    await router({ request: r });
    expect(r.headers[FETCH_CONTEXT_HEADER]!.value).toBe("- - GET");
  });
});

describe("the build-file behaviors (CLOUD-RUN-079)", () => {
  it("serve an own-address app's files on its own address", async () => {
    const r = cfRequest("/apps/dice/_immutable/app.js", { host: DICE, dest: "script" });
    expect(await assets({ request: r })).toBe(r);
  });

  it("answer 404 for another app's files on an own address", async () => {
    for (const path of ["/apps/photos/_immutable/app.js", "/apps/photos/_static/main.dart.js"]) {
      expect(outcome(await assets({ request: cfRequest(path, { host: DICE }) })), path).toBe(404);
    }
  });

  it("answer 404 on a name that no app owns", async () => {
    const r = cfRequest("/apps/chess/_immutable/app.js", { host: "chess.cloud.example.com" });
    expect(outcome(await assets({ request: r }))).toBe(404);
  });

  it("answer 404 for a file on a shared-address app's name, which no page there loads", async () => {
    const r = cfRequest("/apps/photos/_immutable/app.js", { host: "photos.cloud.example.com" });
    expect(outcome(await assets({ request: r }))).toBe(404);
  });

  it("serve every app's files on the main address, where shared-origin pages load them", async () => {
    for (const path of ["/apps/photos/_immutable/a.js", "/apps/dice/_immutable/a.js"]) {
      const r = cfRequest(path, { host: DOMAIN, dest: "script", mode: "no-cors" });
      expect(await assets({ request: r }), path).toBe(r);
    }
  });

  it("forward a navigation to an own-address app's file, which could be a page", async () => {
    const res = await assets({
      request: cfRequest("/apps/dice/_static/index.html", { host: DOMAIN, ...navigate }),
    });
    expect(outcome(res)).toBe(301);
    expect((res as CfResponse).headers!.location!.value).toBe(
      `https://${DICE}/apps/dice/_static/index.html`,
    );
  });
});

describe("the page of a public link", () => {
  const CODE = "AZaz09_-AZaz09_-AZaz09";
  const LINK = `/apps/photos/p/${CODE}`;

  it("has one address on the main hosts, whatever query a chat app adds", async () => {
    const queries: Record<string, string>[] = [{}, { fbclid: "1" }, { a: "1", b: "2" }];
    for (const host of [DOMAIN, CF_NAME]) {
      for (const query of queries) {
        const r = cfRequest(LINK, { host, ...navigate, query });
        expect(await assets({ request: r })).toEqual(cfRequest(LINK, { host, ...navigate }));
      }
    }
  });

  it("answers 404 to another spelling, of which the edge would keep a copy of its own", async () => {
    for (const uri of [
      `/apps/%70hotos/p/${CODE}`,
      `/apps/photos//p/${CODE}`,
      `/apps/photos/./p/${CODE}`,
      `/apps/photos/x/p/${CODE}`,
      `/apps/photos/p/${CODE.slice(3)}%41`,
      `/apps/photos/p/${CODE.slice(1)}/`,
      `/apps/PHOTOS/p/${CODE}`,
    ]) {
      expect(outcome(await assets({ request: cfRequest(uri, { host: DOMAIN }) })), uri).toBe(404);
    }
  });

  it("answers GET and HEAD alone, so no other request goes on to the app", async () => {
    for (const [method, passes] of [
      ["GET", true],
      ["HEAD", true],
      ["OPTIONS", false],
    ] as const) {
      const r = cfRequest(LINK, { host: DOMAIN, method });
      const got = await assets({ request: r });
      expect(passes ? got === r : outcome(got) === 404, method).toBe(true);
    }
  });

  it("never names the host, so the cloud data server knows that the edge keeps a copy", async () => {
    const kept = cfRequest(LINK, { host: DOMAIN });
    await assets({ request: kept });
    expect(kept.headers).not.toHaveProperty(VIEWER_HOST_HEADER);
  });

  it("follows the rules of its app's address", async () => {
    const dice = LINK.replace("photos", "dice");
    const own = cfRequest(dice, { host: DICE, ...navigate });
    expect(await assets({ request: own })).toBe(own);
    expect(outcome(await assets({ request: cfRequest(LINK, { host: DICE }) }))).toBe(404);
    const moved = await assets({
      request: cfRequest(dice, { host: DOMAIN, ...navigate, query: { a: "1" } }),
    });
    expect((moved as CfResponse).headers!.location!.value).toBe(`https://${DICE}${dice}?a=1`);
    // A chat app navigates nowhere, and reads the preview on the main address.
    const chat = cfRequest(dice, { host: DOMAIN });
    expect(await assets({ request: chat })).toBe(chat);
  });
});

describe("an address that holds a step up", () => {
  /** Each function on a way to the gateway, with a place for a segment on every host it serves. */
  const places: { fn: typeof router; host: string; at: (segment: string) => string }[] = [
    ...[DOMAIN, CF_NAME].flatMap((host) => [
      { fn: router, host, at: (s: string) => `/apps/photos/albums/${s}` },
      { fn: router, host, at: (s: string) => `/apps/photos/${s}/albums` },
      { fn: router, host, at: (s: string) => `/auth/${s}` },
      { fn: router, host, at: (s: string) => `/${s}/health` },
      { fn: mainOnly, host, at: (s: string) => `/public-shares/x/file/${s}` },
    ]),
    { fn: router, host: DICE, at: (s) => `/apps/dice/scores/${s}` },
    { fn: router, host: DICE, at: (s) => `/auth/${s}/x` },
    { fn: assets, host: DICE, at: (s) => `/apps/dice/_static/${s}/x` },
    { fn: assets, host: DOMAIN, at: (s) => `/apps/photos/_immutable/${s}` },
  ];

  it("answers 404 in every spelling, on every host (ACCESS-1170, ACCESS-1171)", async () => {
    for (const { fn, host, at } of places) {
      for (const segment of [...STEP_UPS, ...STEP_UPS_BEHIND_A_BROKEN_LETTER]) {
        for (const request of [
          cfRequest(at(segment), { host }),
          cfRequest(at(segment), { host, method: "POST", mode: "cors", dest: "empty" }),
          cfRequest(at(segment), { host, ...navigate }),
        ]) {
          const result = await fn({ request });
          expect(outcome(result), `${host}${at(segment)}`).toBe(404);
          expect((result as CfResponse).headers!["cache-control"]!.value).toBe("no-store");
        }
      }
    }
  });

  it("answers 404 before the address route and the forward of a moved app", async () => {
    for (const uri of ["/apps/%2e%2e/_starkeep/address", "/apps/dice/%2e%2e/scores"]) {
      const request = cfRequest(uri, { host: DOMAIN, ...navigate });
      expect(outcome(await router({ request })), uri).toBe(404);
    }
  });

  it("is no name that only holds dots, percent signs, backslashes or other scripts (ACCESS-1172)", async () => {
    for (const { fn, host, at } of places) {
      for (const name of [...ORDINARY_NAMES, ...LONG_NAMES]) {
        const request = cfRequest(at(name), { host });
        expect(await fn({ request }), `${host}${at(name)}`).toBe(request);
        expect(request.uri).toBe(at(name));
      }
    }
  });

  it("is judged by the path alone, so a query keeps what it holds", async () => {
    const query = { return: "/apps/photos/../x", file: "..%2f.." };
    for (const [fn, uri] of [
      [router, "/apps/photos/api/items"],
      [router, "/auth/complete"],
      [mainOnly, "/public-shares/x/items"],
    ] as const) {
      const request = cfRequest(uri, { host: DOMAIN, query });
      expect(await fn({ request }), uri).toBe(request);
    }
  });

  it("shares its answer with a name that holds the code of a dot, a slash or a percent sign (ACCESS-1174)", async () => {
    for (const { fn, host, at } of places) {
      for (const name of REFUSED_NAMES) {
        const request = cfRequest(at(name), { host });
        expect(outcome(await fn({ request })), `${host}${at(name)}`).toBe(404);
      }
    }
  });

  it("shares its answer with an address that is encoded over and over", async () => {
    expect(ENCODED_OVER_AND_OVER.length).toBeGreaterThan(1950);
    expect(ENCODED_OVER_AND_OVER.length).toBeLessThanOrEqual(ADDRESS_LENGTH_LIMIT);
    for (const fn of [router, mainOnly]) {
      const request = cfRequest(ENCODED_OVER_AND_OVER, { host: DOMAIN });
      expect(outcome(await fn({ request }))).toBe(404);
    }
  });

  it("never passes in a random address, by a second version of the rule", async () => {
    const paths = randomPaths(100_000).filter(holdsStepUp);
    expect(paths.length).toBeGreaterThan(1000);
    const passed: string[] = [];
    for (const path of paths) {
      const request = cfRequest(`/apps/photos${path}`, { host: DOMAIN });
      if (outcome(await router({ request })) !== 404) passed.push(path);
    }
    expect(passed).toEqual([]);
  });

  it("gets the same answer as an address of more than 2,000 characters, whatever the query holds (ACCESS-1175)", async () => {
    expect(ADDRESS_LENGTH_LIMIT).toBe(2000);
    for (const { fn, host, at } of places) {
      const fill = (length: number) => at("x".repeat(length - at("").length));
      const query = { q: "x".repeat(3000) };
      const longest = cfRequest(fill(2000), { host, query });
      expect(await fn({ request: longest }), `${host}${at("")}`).toBe(longest);
      const tooLong = await fn({ request: cfRequest(fill(2001), { host }) });
      expect(outcome(tooLong), `${host}${at("")}`).toBe(404);
      expect((tooLong as CfResponse).headers!["cache-control"]!.value).toBe("no-store");
    }
  });

  it("is refused before a function works on the address in any other way", () => {
    for (const code of [
      edgeRouterFunctionCode(MAP, opts),
      appAssetHostFunctionCode(MAP, opts),
      mainAddressOnlyFunctionCode(opts),
    ]) {
      const handler = code.slice(code.indexOf("function handler(event)"));
      const first = handler.indexOf("request.uri");
      expect(handler.slice(first - "stepsUp(".length, first)).toBe("stepsUp(");
      expect(code).toMatch(/function stepsUp\(s\) \{\s+if \(s\.length > 2000\) return true;/);
    }
  });

  it("is found without work for each character, which CloudFront stops for a long name", () => {
    for (const code of [
      edgeRouterFunctionCode(MAP, opts),
      appAssetHostFunctionCode(MAP, opts),
      mainAddressOnlyFunctionCode(opts),
    ]) {
      expect(costPerCharacter(code, "stepsUp")).toEqual([]);
    }
    const costly = [
      "for (var i = 0; i < s.length; i++) n++;",
      "while (n < s.length) n++;",
      's.replace(/%25/g, "%");',
      's.replaceAll(/%25/g, "%");',
      "s.match(/%/g);",
      's.split("").some(function (c) { return c; });',
      "/x(?: |%20)*y/.test(s);",
      "/^x.*y/.test(s);",
    ];
    for (const line of costly) {
      expect(
        costPerCharacter(`function stepsUp(s) { var n = 0; ${line} }`, "stepsUp"),
        line,
      ).not.toEqual([]);
    }
  });
});

describe("the public-share pages", () => {
  it("answer 404 on an own address, since they are pages", async () => {
    const r = cfRequest("/public-shares/x/items", { host: DICE });
    expect(outcome(await mainOnly({ request: r }))).toBe(404);
  });

  it("pass on the main address and the cloudfront.net name", async () => {
    for (const host of [DOMAIN, CF_NAME]) {
      // The last segments are titles as Drive writes them (`linkFileName`).
      for (const uri of [
        "/public-shares/AZaz09_-AZaz09_-AZaz09/items",
        "/public-shares/x/file/a%20b.pdf",
        "/public-shares/x/file/100%25%20(1)!~*'.txt",
        "/public-shares/x/file/%F0%9F%8F%96%20a%3Fb%23c%26d",
        "/public-shares/x/file/preview",
      ]) {
        const r = cfRequest(uri, { host, query: { cursor: "c" } });
        expect(await mainOnly({ request: r }), host).toEqual(
          cfRequest(uri, { host, query: { cursor: "c" } }),
        );
      }
    }
  });

  it("take every version, ending and query of a link's picture for one address", async () => {
    for (const leaf of ["0011aabb.jpg", "0011aabb.png", "made-up", "%30.jpg"]) {
      const r = cfRequest(`/public-shares/x/preview/${leaf}`, { host: DOMAIN, query: { a: "1" } });
      expect(await mainOnly({ request: r }), leaf).toEqual(
        cfRequest("/public-shares/x/preview", { host: DOMAIN }),
      );
    }
  });

  it("leave a spelling that only the gateway decodes to the default behavior, which names the host", async () => {
    // The cloud data server gives no picture to a request with this header,
    // because no edge keeps a copy of the answer (`cameThroughEdgeCache`).
    const r = cfRequest("/public-shares%2Fx%2Fpreview", { host: DOMAIN });
    expect(await router({ request: r })).toBe(r);
    expect(r.headers[VIEWER_HOST_HEADER]!.value).toBe(DOMAIN);
    const kept = cfRequest("/public-shares/x/preview/1.jpg", { host: DOMAIN });
    expect(((await mainOnly({ request: kept })) as typeof kept).headers).not.toHaveProperty(
      VIEWER_HOST_HEADER,
    );
  });

  it("answer 404 to another spelling of an address, which the cache would keep apart", async () => {
    for (const uri of [
      "/public-shares/x/%70review/1.jpg",
      "/public-shares/%78/preview/1.jpg",
      "/public-shares/x/preview",
      "/public-shares/x/preview/a/1.jpg",
      "/public-shares//x/preview/1.jpg",
      "/%70ublic-shares/x/preview/1.jpg",
      "/public-shares/x/%69tems",
      "/public-shares/x/other",
    ]) {
      const r = cfRequest(uri, { host: DOMAIN });
      expect(outcome(await mainOnly({ request: r })), uri).toBe(404);
    }
  });
});

describe("the public sites", () => {
  it("answer 404 on an own address, since a site's page must not run in an app's origin", async () => {
    const r = cfRequest("/sites/blog/", { host: DICE });
    expect(outcome(await sites({ request: r }))).toBe(404);
  });

  it("keep the site-paths rules on the main address and the cloudfront.net name", async () => {
    for (const host of [DOMAIN, CF_NAME]) {
      const r = cfRequest("/sites/blog/", { host });
      const result = await sites({ request: r });
      expect(outcome(result), host).toBe("origin");
      expect((result as typeof r).uri, host).toBe("/sites/blog/index.html");
    }
  });
});

// F4, APP-LIFE-293: an app that moved, and the old address's drain.
describe("a moved app", () => {
  const now = Math.floor(Date.now() / 1000);
  const day = 24 * 60 * 60;
  // dice moved onto its own address and photos back to the shared one a day
  // ago; chess moved back to the shared one 31 days ago.
  const MOVED: AddressMap = {
    own: ["dice"],
    shared: ["chess", "photos"],
    moved: { dice: now - day, photos: now - day, chess: now - 31 * day },
  };
  const moved = loadFunction(edgeRouterFunctionCode(MOVED, opts));
  const PHOTOS_OLD = "photos.cloud.example.com";
  const CHESS_OLD = "chess.cloud.example.com";

  async function address(host: string, appId: string, entries = MOVED) {
    const fn = entries === MOVED ? moved : loadFunction(edgeRouterFunctionCode(entries, opts));
    const res = (await fn({
      request: cfRequest(`/apps/${appId}/_starkeep/address`, { host, dest: "empty", mode: "cors" }),
    })) as CfResponse & { body?: { data: string } };
    return {
      status: outcome(res),
      body: res.statusCode === 200 ? (JSON.parse(res.body!.data) as unknown) : null,
      res,
    };
  }

  describe("the address route", () => {
    it("names the own address on a main address, with the drain's end", async () => {
      for (const host of [DOMAIN, CF_NAME]) {
        const { status, body, res } = await address(host, "dice");
        expect(status).toBe(200);
        expect(body).toEqual({
          address: `https://${DICE}`,
          drainUntil: now - day + 30 * day,
          map: addressMapVersion(MOVED),
        });
        expect(res.headers!["cache-control"]!.value).toBe("no-store");
      }
    });

    it("names the requesting main address for a shared-address app, and for an app it does not know", async () => {
      expect((await address(CF_NAME, "photos")).body).toEqual({
        address: `https://${CF_NAME}`,
        drainUntil: now - day + 30 * day,
        map: addressMapVersion(MOVED),
      });
      expect((await address(DOMAIN, "ghost")).body).toEqual({
        address: `https://${DOMAIN}`,
        drainUntil: null,
        map: addressMapVersion(MOVED),
      });
    });

    it("names the app's own address there, and the main domain on an old own address", async () => {
      expect((await address(DICE, "dice")).body).toMatchObject({ address: `https://${DICE}` });
      expect((await address(PHOTOS_OLD, "photos")).body).toMatchObject({
        address: `https://${DOMAIN}`,
      });
    });

    it("answers 404 for another app on an own address, and on another app's old address", async () => {
      expect((await address(DICE, "photos")).status).toBe(404);
      expect((await address(PHOTOS_OLD, "dice")).status).toBe(404);
      expect((await address("ghost.cloud.example.com", "ghost")).status).toBe(404);
    });

    it("answers a null drain when the map holds no move, and for a name the map does not hold", async () => {
      expect((await address(DOMAIN, "dice", MAP)).body).toMatchObject({ drainUntil: null });
      expect((await address(DOMAIN, "constructor")).body).toMatchObject({ drainUntil: null });
    });
  });

  /** A POST of the drain to `path` on `host`, with every cookie a member may hold. */
  function drain(host: string, path: string, keyHeader = true) {
    return cfRequest(path, {
      host,
      method: "POST",
      dest: "empty",
      mode: "cors",
      site: "same-origin",
      cookies: { sk_token: "t", "__Host-sk_token": "h" },
      ...(keyHeader ? { headers: { "x-starkeep-browser-key-id": "k1" } } : {}),
    });
  }

  it("keeps the cookies of the drain's two requests on a main address inside the window", async () => {
    for (const path of ["/apps/dice/sync/exchange", "/apps/dice/api/session/browser-key"]) {
      const r = drain(DOMAIN, path);
      expect(await moved({ request: r }), path).toBe(r);
      expect(Object.keys(r.cookies), path).toEqual(["sk_token", "__Host-sk_token"]);
      expect(r.headers[HOST_MODE_HEADER]!.value).toBe("shared");
    }
  });

  it("removes the cookies of every other request there, as before the move (ACCESS-248)", async () => {
    for (const r of [
      drain(DOMAIN, "/apps/dice/sync/exchange", false),
      drain(DOMAIN, "/apps/dice/api/scores"),
      drain(DOMAIN, "/apps/dice/api/session/refresh"),
      { ...drain(DOMAIN, "/apps/dice/sync/exchange"), method: "GET" },
    ]) {
      await moved({ request: r });
      expect(r.cookies, `${r.method} ${r.uri}`).toEqual({});
    }
  });

  it("removes them after the window, and when the map holds no move", async () => {
    const after = loadFunction(
      edgeRouterFunctionCode({ ...MAP, moved: { dice: now - 31 * day } }, opts),
    );
    for (const fn of [after, router]) {
      const r = drain(DOMAIN, "/apps/dice/sync/exchange");
      await fn({ request: r });
      expect(r.cookies).toEqual({});
    }
  });

  it("still forwards a navigation inside the window (APP-LIFE-310)", async () => {
    const res = await moved({ request: cfRequest("/apps/dice/", { host: DOMAIN, ...navigate }) });
    expect(outcome(res)).toBe(301);
  });

  it("passes the drain on an old own address inside the window, with the own address's cookies", async () => {
    for (const path of ["/apps/photos/sync/exchange", "/apps/photos/api/session/browser-key"]) {
      const r = drain(PHOTOS_OLD, path);
      expect(await moved({ request: r }), path).toBe(r);
      expect(r.headers[HOST_MODE_HEADER]!.value).toBe("own");
      expect(r.headers[VIEWER_HOST_HEADER]!.value).toBe(PHOTOS_OLD);
    }
  });

  it("answers 404 there for anything else, after the window, and for another app's drain", async () => {
    for (const [host, path, keyHeader] of [
      [PHOTOS_OLD, "/apps/photos/sync/exchange", false],
      [PHOTOS_OLD, "/apps/photos/api/scores", true],
      [PHOTOS_OLD, "/apps/dice/sync/exchange", true],
      [CHESS_OLD, "/apps/chess/sync/exchange", true],
    ] as const) {
      expect(outcome(await moved({ request: drain(host, path, keyHeader) })), path).toBe(404);
    }
  });

  // F12, APP-LIFE-315: a member whose session on the old address ended signs in there.
  it("lets a drain's sign-in stay on a main address inside the window, and forwards any other", async () => {
    const start = (query: Record<string, string>, fn = moved) =>
      fn({ request: cfRequest("/auth/start", { host: DOMAIN, ...navigate, query }) });
    expect(await start({ app: "dice", return: "/apps/dice/", drain: "1" })).toMatchObject({
      uri: "/auth/start",
    });
    expect(outcome(await start({ app: "dice", return: "/apps/dice/" }))).toBe(301);
    const after = loadFunction(
      edgeRouterFunctionCode({ ...MAP, moved: { dice: now - 31 * day } }, opts),
    );
    expect(outcome(await start({ app: "dice", drain: "1" }, after))).toBe(301);
  });

  it("passes the sign-in routes on an old own address inside the window, with host mode own", async () => {
    for (const path of ["/auth/start", "/auth/complete"]) {
      const r = cfRequest(path, { host: PHOTOS_OLD, ...navigate, query: { app: "photos" } });
      expect(await moved({ request: r }), path).toBe(r);
      expect(r.headers[HOST_MODE_HEADER]!.value).toBe("own");
      const late = cfRequest(path, { host: CHESS_OLD, ...navigate, query: { app: "chess" } });
      expect(outcome(await moved({ request: late })), path).toBe(404);
    }
    const other = cfRequest("/auth/sign-out", { host: PHOTOS_OLD, ...navigate });
    expect(outcome(await moved({ request: other }))).toBe(404);
  });
});

describe("size", () => {
  const EMPTY: AddressMap = { own: [], shared: [], moved: {} };
  // 23 apps with 63-character ids, every one on its own address and moved
  // this month: the fewest apps the map holds (F141).
  const ids = Array.from(
    { length: 23 },
    (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(61)}`,
  );
  const FULL: AddressMap = {
    own: ids,
    shared: [],
    moved: Object.fromEntries(ids.map((id) => [id, 1765900000])),
  };

  it("keeps every function under CloudFront's 10 KB limit with a full map", () => {
    for (const code of [
      edgeRouterFunctionCode(FULL, opts),
      appAssetHostFunctionCode(FULL, opts),
      mainAddressOnlyFunctionCode(opts),
      sitePathsFunctionCode(opts),
    ]) {
      expect(Buffer.byteLength(code)).toBeLessThan(10 * 1024);
    }
  });

  it("keeps the router's rules under 9 KB, so the map keeps at least 1 KB", () => {
    const code = edgeRouterFunctionCode(EMPTY, opts);
    expect(Buffer.byteLength(code)).toBeLessThan(9 * 1024);
  });
});
