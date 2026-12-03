/**
 * The edge's host rules for apps on their own addresses (STA-95).
 *
 * A browser isolates storage and scopes cookies by host, so the host an app's
 * script runs on decides what that script reaches. These tests run the
 * deployed function sources (edge-functions.ts) against a fake KeyValueStore.
 * The deployment's domain is `cloud.example.com`; "dice" has its own address
 * and "photos" is installed on the shared one.
 */
import { describe, expect, it } from "vitest";
import {
  FETCH_CONTEXT_HEADER,
  HOST_MODE_HEADER,
  OWN_APP_HEADER,
  VIEWER_HOST_HEADER,
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  keyValueStoreIdOf,
  mainAddressOnlyFunctionCode,
  ownAddressKey,
  ownAddressOf,
  ownAddressRouterFunctionCode,
  ownDistributionKey,
  SHARED_ADDRESS_VALUE,
  sitePathsFunctionCode,
} from "../src/builtin-programs/edge-functions";
import {
  cfContext,
  cfRequest,
  loadFunction,
  outcome,
  type CfRequest,
  type CfResponse,
} from "./helpers/cf-function";

const DOMAIN = "cloud.example.com";
const DICE = "dice.cloud.example.com";
const CF_NAME = "d111.cloudfront.net";
const STORE = {
  [ownAddressKey("dice")]: ownAddressOf("dice", DOMAIN),
  [ownAddressKey("photos")]: SHARED_ADDRESS_VALUE,
};
const opts = { ownAddressDomain: DOMAIN };

const kvsIds: string[] = [];
const router = loadFunction(edgeRouterFunctionCode("store-1", opts), STORE, kvsIds);
const assets = loadFunction(appAssetHostFunctionCode("store-1", opts), STORE);
const mainOnly = loadFunction(mainAddressOnlyFunctionCode(opts));
const sites = loadFunction(sitePathsFunctionCode(opts));

const navigate = { dest: "document", mode: "navigate", site: "none" };

describe("store entries", () => {
  it("name an app's own address under the deployment's domain", () => {
    expect(ownAddressKey("dice")).toBe("app:dice");
    expect(ownAddressOf("dice", DOMAIN)).toBe(DICE);
  });

  it("read the store the program associates, by the id in its ARN", () => {
    expect(keyValueStoreIdOf("arn:aws:cloudfront::111122223333:key-value-store/abc-123")).toBe(
      "abc-123",
    );
    expect(kvsIds).toEqual(["store-1"]);
  });

  it("refuse an id or a domain that could break out of the source", () => {
    expect(() => edgeRouterFunctionCode('x"; evil', opts)).toThrow();
    expect(() => edgeRouterFunctionCode("x", { ownAddressDomain: 'a"b' })).toThrow();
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

  it("ignores an entry that names another host, as after a domain change", async () => {
    const stale = loadFunction(edgeRouterFunctionCode("s", opts), {
      [ownAddressKey("dice")]: "dice.old.example.com",
    });
    const r = cfRequest("/apps/dice/", { host: DOMAIN, ...navigate, cookies: { sk_token: "t" } });
    expect(outcome(await stale({ request: r }))).toBe("origin");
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

  it("answers 404 for another app's pages, the root, shared files and other platform paths", async () => {
    for (const path of [
      "/apps/photos/",
      "/apps/photos/data/records",
      "/",
      "/shared/u/image/abc",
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
    const none = loadFunction(edgeRouterFunctionCode("s", { ownAddressDomain: "" }), STORE);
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

describe("the public-share pages", () => {
  it("answer 404 on an own address, since they are pages", async () => {
    const r = cfRequest("/public-shares/x/items", { host: DICE });
    expect(outcome(await mainOnly({ request: r }))).toBe(404);
  });

  it("pass on the main address and the cloudfront.net name", async () => {
    for (const host of [DOMAIN, CF_NAME]) {
      const r = cfRequest("/public-shares/x/items", { host });
      expect(await mainOnly({ request: r }), host).toBe(r);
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

describe("the own-app header", () => {
  it("names the app on its own address, and drops a viewer's value elsewhere", async () => {
    const own = cfRequest("/apps/dice/scores", {
      host: DICE,
      cookies: { "__Host-sk_token": "t" },
      headers: { [OWN_APP_HEADER]: "photos" },
    });
    await router({ request: own });
    expect(own.headers[OWN_APP_HEADER]!.value).toBe("dice");
    for (const host of [DOMAIN, CF_NAME]) {
      const main = cfRequest("/apps/photos/data/x", {
        host,
        method: "POST",
        headers: { [OWN_APP_HEADER]: "dice" },
      });
      await router({ request: main });
      expect(main.headers[OWN_APP_HEADER], host).toBeUndefined();
    }
  });
});

/*
 * A deployment with no custom domain answers on its cloudfront.net name,
 * MAIN. "dice" answers on its own distribution, DICE_CF. "chess" moved back to
 * the shared address and kept its distribution, CHESS_CF. "notes" moved to its
 * name under a later domain and kept its distribution, NOTES_CF.
 */
const MAIN = "d000main.cloudfront.net";
const DICE_CF = "d222dice.cloudfront.net";
const CHESS_CF = "d333chess.cloudfront.net";
const NOTES_CF = "d444notes.cloudfront.net";
const CF_STORE = {
  [ownAddressKey("dice")]: DICE_CF,
  [ownDistributionKey(DICE_CF)]: "dice",
  [ownAddressKey("photos")]: SHARED_ADDRESS_VALUE,
  [ownAddressKey("chess")]: SHARED_ADDRESS_VALUE,
  [ownDistributionKey(CHESS_CF)]: "chess",
  [ownAddressKey("notes")]: "notes.cloud.example.com",
  [ownDistributionKey(NOTES_CF)]: "notes",
};
const cfOpts = { ownAddressDomain: "" };
const cfRouter = loadFunction(edgeRouterFunctionCode("store-1", cfOpts), CF_STORE);
const ownKvsIds: string[] = [];
const ownRouter = loadFunction(
  ownAddressRouterFunctionCode("store-1", { ...cfOpts, mainHost: MAIN }),
  CF_STORE,
  ownKvsIds,
);
const on = (host: string, request: CfRequest) => ownRouter({ request, context: cfContext(host) });

describe("on the main address of a cloud without a custom domain", () => {
  it("forwards a navigation to an app on its own distribution, without a custom domain (APP-LIFE-290)", async () => {
    const res = await cfRouter({
      request: cfRequest("/apps/dice/scores", { host: MAIN, ...navigate, query: { week: "3" } }),
    });
    expect(outcome(res)).toBe(301);
    expect((res as CfResponse).headers!.location!.value).toBe(
      `https://${DICE_CF}/apps/dice/scores?week=3`,
    );
  });

  it("strips cookies from an own-distribution app's requests on the main address (ACCESS-248)", async () => {
    const r = cfRequest("/apps/dice/api/scores", {
      host: MAIN,
      method: "POST",
      dest: "empty",
      mode: "cors",
      cookies: { sk_token: "t", sk_session: "s" },
    });
    expect(outcome(await cfRouter({ request: r }))).toBe("origin");
    expect(r.cookies).toEqual({});
  });

  it("sends a sign-in for an own-distribution app to its distribution", async () => {
    const res = await cfRouter({
      request: cfRequest("/auth/start", { host: MAIN, ...navigate, query: { app: "dice" } }),
    });
    expect((res as CfResponse).headers!.location!.value).toBe(
      `https://${DICE_CF}/auth/start?app=dice`,
    );
  });

  it("keeps an app whose entry names a host under a removed domain on the shared address", async () => {
    const r = cfRequest("/apps/notes/", { host: MAIN, ...navigate, cookies: { sk_token: "t" } });
    expect(await cfRouter({ request: r })).toBe(r);
    expect(r.cookies.sk_token!.value).toBe("t");
  });

  it("forwards to an own distribution on a cloud whose domain cannot serve own addresses yet", async () => {
    const pending = loadFunction(edgeRouterFunctionCode("s", { ownAddressDomain: "" }), CF_STORE);
    const res = await pending({
      request: cfRequest("/apps/dice/", { host: DOMAIN, ...navigate }),
    });
    expect((res as CfResponse).headers!.location!.value).toBe(`https://${DICE_CF}/apps/dice/`);
  });

  it("never treats a cloudfront.net entry as an own address under the domain", async () => {
    const withDomain = loadFunction(edgeRouterFunctionCode("s", opts), {
      [ownAddressKey("dice")]: DICE_CF,
    });
    expect(outcome(await withDomain({ request: cfRequest("/apps/dice/", { host: DICE }) }))).toBe(
      404,
    );
    const res = await withDomain({ request: cfRequest("/apps/dice/", { host: DOMAIN, ...navigate }) });
    expect((res as CfResponse).headers!.location!.value).toBe(`https://${DICE_CF}/apps/dice/`);
  });
});

describe("on an app's own distribution", () => {
  it("reads the platform's store", () => {
    expect(ownDistributionKey(DICE_CF)).toBe(`host:${DICE_CF}`);
    expect(ownKvsIds).toEqual(["store-1"]);
  });

  it("serves the app's pages, data paths and the sign-in routes, with the headers the origin trusts", async () => {
    for (const [path, method] of [
      ["/apps/dice/scores", "GET"],
      ["/apps/dice/data/records", "POST"],
      ["/apps/dice/sign-in", "GET"],
      ["/auth/start", "GET"],
      ["/auth/complete", "GET"],
      ["/apps/dice/sync/exchange", "POST"],
    ] as const) {
      const r = cfRequest(path, {
        host: DICE_CF,
        method,
        site: "same-origin",
        mode: "cors",
        cookies: { "__Host-sk_token": "t" },
        headers: {
          [VIEWER_HOST_HEADER]: "evil.example",
          [HOST_MODE_HEADER]: "shared",
          [OWN_APP_HEADER]: "photos",
          [FETCH_CONTEXT_HEADER]: "x",
        },
      });
      expect(outcome(await on(DICE_CF, r)), path).toBe("origin");
      expect(r.headers[VIEWER_HOST_HEADER]!.value, path).toBe(DICE_CF);
      expect(r.headers[HOST_MODE_HEADER]!.value, path).toBe("own");
      expect(r.headers[OWN_APP_HEADER]!.value, path).toBe("dice");
      expect(r.headers[FETCH_CONTEXT_HEADER]!.value, path).toBe(`same-origin cors ${method}`);
    }
  });

  it("an own distribution answers 404 outside its app, and for an unknown host (CLOUD-RUN-081)", async () => {
    for (const path of [
      "/apps/photos/",
      "/apps/d%69ce/",
      "/",
      "/shared/u/image/abc",
      "/public-shares/x/items",
      "/sites/blog/",
      "/apps/starkeep-drive/sync/exchange",
      "/health",
    ]) {
      const r = cfRequest(path, { host: DICE_CF, ...navigate, cookies: { "__Host-sk_token": "t" } });
      expect(outcome(await on(DICE_CF, r)), path).toBe(404);
    }
    const stray = cfRequest("/apps/dice/", { host: "d999.cloudfront.net", ...navigate });
    expect(outcome(await on("d999.cloudfront.net", stray))).toBe(404);
  });

  it("names the app by the distribution, not by the Host a viewer sends", async () => {
    const r = cfRequest("/apps/chess/", { host: CHESS_CF, ...navigate, cookies: { "__Host-sk_token": "t" } });
    expect(outcome(await on(DICE_CF, r))).toBe(404);
  });

  it("sends a sessionless page load, or one with only a plain sk_token, to sign-in", async () => {
    for (const cookies of [{}, { sk_token: "planted" }]) {
      const res = await on(DICE_CF, cfRequest("/apps/dice/scores", { host: DICE_CF, ...navigate, cookies }));
      expect(outcome(res)).toBe(302);
      expect((res as CfResponse).headers!.location!.value).toBe("/apps/dice/sign-in");
    }
  });

  it("canonicalizes the app root, as the main address does", async () => {
    const r = cfRequest("/apps/dice/", { host: DICE_CF, cookies: { "__Host-sk_token": "t" } });
    expect(outcome(await on(DICE_CF, r))).toBe("origin");
    expect(r.uri).toBe("/apps/dice");
  });

  it("serves the app's build files without a session, and no other app's", async () => {
    for (const path of ["/apps/dice/_immutable/app.js", "/apps/dice/_static/index.html"]) {
      const r = cfRequest(path, { host: DICE_CF, ...navigate });
      expect(outcome(await on(DICE_CF, r)), path).toBe("origin");
    }
    const other = cfRequest("/apps/photos/_immutable/app.js", { host: DICE_CF, dest: "script" });
    expect(outcome(await on(DICE_CF, other))).toBe(404);
  });

  it("a retired own distribution forwards a navigation to the main address (APP-LIFE-303)", async () => {
    const res = await on(
      CHESS_CF,
      cfRequest("/apps/chess/games/7", { host: CHESS_CF, ...navigate, query: { move: "e4" } }),
    );
    expect(outcome(res)).toBe(301);
    expect((res as CfResponse).headers!.location!.value).toBe(
      `https://${MAIN}/apps/chess/games/7?move=e4`,
    );
  });

  it("a retired own distribution forwards a navigation under the new domain (APP-LIFE-305)", async () => {
    const res = await on(NOTES_CF, cfRequest("/apps/notes/n/1", { host: NOTES_CF, ...navigate }));
    expect((res as CfResponse).headers!.location!.value).toBe(
      "https://notes.cloud.example.com/apps/notes/n/1",
    );
  });

  it("a retired own distribution answers 404 for anything but a navigation to its app's pages", async () => {
    for (const [path, extra] of [
      ["/apps/chess/data/x", { method: "POST", dest: "empty", mode: "cors" }],
      ["/auth/start", navigate],
      ["/apps/photos/", navigate],
      ["/", navigate],
    ] as const) {
      const r = cfRequest(path, { host: CHESS_CF, ...extra });
      expect(outcome(await on(CHESS_CF, r)), path).toBe(404);
    }
  });

  it("answers 404 once the app is gone from the store (APP-LIFE-296)", async () => {
    const gone = loadFunction(
      ownAddressRouterFunctionCode("s", { ...cfOpts, mainHost: MAIN }),
      { [ownDistributionKey(DICE_CF)]: "dice" },
    );
    const res = await gone({
      request: cfRequest("/apps/dice/", { host: DICE_CF, ...navigate }),
      context: cfContext(DICE_CF),
    });
    expect(outcome(res)).toBe(404);
  });

  it("refuses a main host that could break out of the source", () => {
    expect(() => ownAddressRouterFunctionCode("s", { ...cfOpts, mainHost: 'a"b' })).toThrow();
  });
});

describe("size", () => {
  it("keeps every function under CloudFront's 10 KB limit", () => {
    for (const code of [
      edgeRouterFunctionCode("0123456789abcdef0123456789abcdef", opts),
      appAssetHostFunctionCode("0123456789abcdef0123456789abcdef", opts),
      mainAddressOnlyFunctionCode(opts),
      sitePathsFunctionCode(opts),
      ownAddressRouterFunctionCode("0123456789abcdef0123456789abcdef", {
        ...opts,
        mainHost: "a-very-long-main-host-name.cloud.example.com",
      }),
    ]) {
      expect(Buffer.byteLength(code)).toBeLessThan(10 * 1024);
    }
  });
});
