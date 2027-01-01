/**
 * buildCloudDataServerProgram's CloudFront distribution under Pulumi's runtime
 * mocks — no cloud, no engine.
 *
 * The distribution's behavior/policy wiring is otherwise only asserted by the
 * tier-3 AWS journey (opt-in, real account, tens of minutes). These are the
 * regressions that journey would catch but nothing else would, made cheap:
 *
 *   - the default behavior's Managed-AllViewerExceptHostHeader origin request
 *     policy, which is the ONLY reason Authorization (Cognito JWT) and the HMAC
 *     signature headers survive the edge with caching disabled — and the only
 *     reason the viewer Host header is stripped so the HTTP API accepts the
 *     origin request at all;
 *   - the common-data/* cache policy excluding query strings from the cache key,
 *     without which every freshly-signed URL is a distinct key and Part B's edge
 *     cache never hits (a silent perf regression — everything still *works*);
 *   - the structural confinement Part B's trust analysis rests on: `common-data/*` is
 *     the only path that routes to the S3 files origin, and the bucket policy
 *     admits the distribution to `common-data/*` only, so apps/* private bytes are
 *     unreachable through the edge no matter what gets signed.
 */
import { buildAddressMap } from "../src/edge-address-map";
import { describe, it, expect, beforeAll } from "vitest";
import { unwrapSecrets } from "./pulumi-secrets";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { buildCloudDataServerProgram } from "../src/builtin-programs/cloud-data-server-program";
import type { CloudDataServerProgramContext } from "../src/builtin-programs/cloud-data-server-program";
import {
  ADDRESS_LENGTH_LIMIT,
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  mainAddressOnlyFunctionCode,
  commonDataFilePathFunctionCode,
  sitePathsFunctionCode,
} from "../src/builtin-programs/edge-functions";
import { SITE_HEADERS_FUNCTION_CODE } from "../src/builtin-programs/site-headers-function";
import { COMMON_DATA_HEADERS_FUNCTION_CODE } from "../src/builtin-programs/common-data-headers-function";
import { SITE_PATHS_FUNCTION_CODE } from "../src/builtin-programs/site-paths-function";
import { awaitsInArguments, cfRequest, loadFunction, outcome } from "./helpers/cf-function";
import { STEP_UPS, STEP_UPS_BEHIND_A_BROKEN_LETTER } from "./helpers/step-up-addresses";

interface CreatedResource {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const created: CreatedResource[] = [];

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs): {
      id: string;
      state: Record<string, unknown>;
    } {
      created.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) });
      const extra: Record<string, unknown> = {};
      if (args.type.endsWith("apigatewayv2/api:Api")) {
        extra.apiEndpoint = "https://mockapi.execute-api.us-east-2.amazonaws.com";
      }
      // The TLS provider makes key material at apply time; the program derives
      // the CloudFront origin secret from it.
      if (args.type === "tls:index/privateKey:PrivateKey") {
        extra.privateKeyPem = `mock-private-key-${args.name}`;
        extra.publicKeyPem = `mock-public-key-${args.name}`;
      }
      if (args.type.endsWith("cloudfront/distribution:Distribution")) {
        extra.domainName = `${args.name}.cloudfront.net`;
      }
      return {
        id: `${args.name}-id`,
        state: { ...args.inputs, arn: `arn:fake:${args.name}`, ...extra },
      };
    },
    // The managed cache / origin-request policies are looked up by NAME through
    // data-source calls, so the mock echoes the name back as the id. That makes
    // each behavior's policy id assertable as the managed policy it asked for —
    // which is the actual contract here (AWS's opaque uuids are not).
    call(args: pulumi.runtime.MockCallArgs) {
      if (args.token === "aws:cloudfront/getCachePolicy:getCachePolicy") {
        return { id: `cache:${args.inputs.name}` };
      }
      if (args.token === "aws:cloudfront/getOriginRequestPolicy:getOriginRequestPolicy") {
        return { id: `originRequest:${args.inputs.name}` };
      }
      return args.inputs;
    },
  },
  "starkeep-test-project",
  "starkeep-test-stack",
  false,
);

const distZipPath = mkdtempSync(join(tmpdir(), "cds-cdn-dist-"));

const ctx: CloudDataServerProgramContext = {
  stackPrefix: "starkeep",
  region: "us-east-2",
  accountId: "111122223333",
  appRoleArn: "arn:aws:iam::111122223333:role/starkeep-app-cloud-data-server-role",
  distZipPath,
  bundleHash: "abc123hash",
  userPoolId: "us-east-2_pool",
  cloudAppsUserPoolClientId: "client123",
  mobileAppsUserPoolClientId: "mobileclient789",
  connectorsUserPoolClientId: "connclient000",
  cognitoDomain: "teststack-123.auth.us-east-1.amazoncognito.com",
  deviceUserPoolClientId: "deviceclient456",
  ephemeral: false,
  costReport: true,
  // The registry's rows: a shared app that moved an hour ago, and one whose
  // move left the drain window long ago.
  ownAddressRows: [
    { appId: "chess", ownAddress: null, movedAt: Math.floor(Date.now() / 1000) - 3600 },
    { appId: "dice", ownAddress: null, movedAt: 1_000_000_000 },
  ],
};

interface CacheBehavior {
  pathPattern?: string;
  targetOriginId: string;
  cachePolicyId?: string;
  originRequestPolicyId?: string;
  trustedKeyGroups?: string[];
  allowedMethods: string[];
  viewerProtocolPolicy: string;
}

let distribution: CreatedResource;
let defaultBehavior: CacheBehavior;
let orderedBehaviors: CacheBehavior[];
let programOutputs: Record<string, unknown>;

/** The one behavior whose pathPattern matches, or undefined. */
const behaviorFor = (pattern: string): CacheBehavior | undefined =>
  orderedBehaviors.find((b) => b.pathPattern === pattern);

beforeAll(async () => {
  const outputs = await buildCloudDataServerProgram(ctx)();
  // Force resolution of every output so all resource registrations settle.
  programOutputs = {};
  for (const [key, value] of Object.entries(outputs)) {
    programOutputs[key] = pulumi.Output.isInstance(value)
      ? await new Promise((resolve) => (value as pulumi.Output<unknown>).apply(resolve))
      : value;
  }

  distribution = created.find((r) => r.type.endsWith("cloudfront/distribution:Distribution"))!;
  defaultBehavior = distribution.inputs.defaultCacheBehavior as CacheBehavior;
  orderedBehaviors = distribution.inputs.orderedCacheBehaviors as CacheBehavior[];
});

/** The path of a public link's page, with the 22 characters of a link token. */
const LINK_PAGES = `/apps/*/p/${"?".repeat(22)}`;

describe("default behavior — auth headers must survive the edge", () => {
  it("forwards all viewer headers except Host (Authorization + HMAC signatures reach the origin)", () => {
    // Drop this policy and browser JWT calls and Lambda→gateway HMAC calls both
    // break in production, while every unauthenticated test still passes.
    expect(defaultBehavior.originRequestPolicyId).toBe(
      "originRequest:Managed-AllViewerExceptHostHeader",
    );
  });

  it("disables caching so authenticated API responses are never served from the edge", () => {
    expect(defaultBehavior.cachePolicyId).toBe("cache:Managed-CachingDisabled");
  });

  it("allows write verbs — the SPA POSTs/PUTs through the distribution", () => {
    // A GET/HEAD-only default behavior 405s every write the browser makes.
    expect(defaultBehavior.allowedMethods).toEqual(
      expect.arrayContaining(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]),
    );
  });

  it("sends everything else to the gateway origin", () => {
    expect(defaultBehavior.targetOriginId).toBe("api-gateway");
  });
});

describe("app build output — served from the app assets bucket", () => {
  it("caches /apps/*/_immutable/* optimally against the app assets bucket", () => {
    const behavior = behaviorFor("/apps/*/_immutable/*");
    expect(behavior).toBeDefined();
    expect(behavior!.cachePolicyId).toBe("cache:Managed-CachingOptimized");
    expect(behavior!.targetOriginId).toBe("app-assets-s3");
  });

  it("serves /apps/*/_static/* from the same bucket, read-only", () => {
    // The objects carry `max-age=0, must-revalidate` (static-assets.test.ts),
    // so the edge revalidates against S3 and no request reaches Lambda.
    const behavior = behaviorFor("/apps/*/_static/*");
    expect(behavior).toBeDefined();
    expect(behavior!.targetOriginId).toBe("app-assets-s3");
    expect(behavior!.allowedMethods).toEqual(["GET", "HEAD"]);
  });

  it("names only the two reserved prefixes and the public links' pages under /apps/", () => {
    // The distribution used to name `/apps/*/_next/static/*` while apps still
    // built with Next. A behavior for a path the platform does not upload
    // would answer 403 from S3, so the platform offers exactly the prefixes
    // the installer copies.
    const appBehaviors = orderedBehaviors
      .flatMap((b) => b.pathPattern ?? [])
      .filter((p) => p.startsWith("/apps/"));
    expect(appBehaviors).toEqual(["/apps/*/_immutable/*", "/apps/*/_static/*", LINK_PAGES]);
  });

  it("reads the bootstrap bucket through Origin Access Control", () => {
    const origins = distribution.inputs.origins as Array<Record<string, unknown>>;
    const assets = origins.find((o) => o.originId === "app-assets-s3");
    expect(assets?.domainName).toMatch(
      /^starkeep-app-assets-\d+-[a-z0-9-]+\.s3\.[a-z0-9-]+\.amazonaws\.com$/,
    );
    expect(assets?.originAccessControlId).toBeTruthy();
    expect(assets).not.toHaveProperty("s3OriginConfig");
  });

  it("creates no bucket or bucket policy for it, which the bootstrap stack owns", () => {
    const own = created.filter(
      (r) => r.type.startsWith("aws:s3/") && r.name.includes("app-assets"),
    );
    expect(own).toEqual([]);
  });
});

/** A CloudFront path pattern, whose `*` matches any characters, slashes included. */
function cloudFrontPattern(pattern: string): RegExp {
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/** The bucket key the /sites/* function reads for a file of the blog app's site. */
function siteObjectKey(file: string): string {
  const handler = new Function(`${SITE_PATHS_FUNCTION_CODE}; return handler;`)() as (
    e: unknown,
  ) => {
    uri: string;
  };
  const request = { uri: `/sites/blog/${file}`, querystring: {} };
  return handler({ request }).uri.slice(1);
}

describe("/sites/* — public sites", () => {
  // SITES-006
  it("serves public sites from the app assets bucket, so no visit reaches Lambda", () => {
    const behavior = behaviorFor("/sites/*") as CacheBehavior & {
      functionAssociations?: Array<{ eventType: string; functionArn: string }>;
    };
    expect(behavior).toBeDefined();
    expect(behavior.targetOriginId).toBe("app-assets-s3");
    expect(behavior.allowedMethods).toEqual(["GET", "HEAD"]);
    expect(behavior.cachePolicyId).toBe("cache:Managed-CachingOptimized");
    expect(behavior.trustedKeyGroups ?? []).toEqual([]);
  });

  // SITES-022
  it("runs the site-paths and site-headers functions, not the signed-out redirect", () => {
    const behavior = behaviorFor("/sites/*") as CacheBehavior & {
      functionAssociations?: Array<{ eventType: string; functionArn: string }>;
    };
    const code = (name: string) =>
      created.find((r) => r.type.endsWith("cloudfront/function:Function") && r.name === name)
        ?.inputs.code;
    expect(code("site-paths")).toBe(sitePathsFunctionCode({ ownAddressDomain: "" }));
    expect(code("site-headers")).toBe(SITE_HEADERS_FUNCTION_CODE);
    expect(behavior.functionAssociations).toEqual([
      { eventType: "viewer-request", functionArn: "arn:fake:site-paths" },
      { eventType: "viewer-response", functionArn: "arn:fake:site-headers" },
    ]);
  });

  // SITES-022. CloudFront's `*` matches slashes, so `/apps/*/_static/*` covers
  // a site file inside any folder named `_static`, and answers it with no
  // sandbox header. The sandbox holds only if no behavior but /sites/* can
  // reach a site's object.
  it.each(["_static/x.html", "docs/_immutable/x.html"])(
    "reaches a site's %s only through /sites/*",
    (file) => {
      const path = `/${siteObjectKey(file)}`;
      const matching = orderedBehaviors
        .filter((b) => b.targetOriginId === "app-assets-s3" && b.pathPattern !== "/sites/*")
        .flatMap((b) => b.pathPattern ?? [])
        .filter((pattern) => cloudFrontPattern(pattern).test(path));
      expect(matching).toEqual([]);
    },
  );
});

describe("/public-shares/* — anonymous public-share items pages", () => {
  it("caches for a minute, keyed by path and query string", () => {
    // The token is in the path and the cursor in the query, so both must
    // separate entries; a minute bounds both the Lambda cost of a refresh
    // burst and how long a revoked link answers from the edge.
    const behavior = behaviorFor("/public-shares/*");
    expect(behavior).toBeDefined();
    expect(behavior!.targetOriginId).toBe("api-gateway");
    expect(behavior!.allowedMethods).toEqual(["GET", "HEAD"]);
    const policy = created.find(
      (r) =>
        r.type.endsWith("cloudfront/cachePolicy:CachePolicy") &&
        `${r.name}-id` === behavior!.cachePolicyId,
    );
    expect(policy).toBeDefined();
    expect(policy!.inputs.maxTtl).toBe(60);
    const params = policy!.inputs.parametersInCacheKeyAndForwardedToOrigin as {
      queryStringsConfig: { queryStringBehavior: string };
      cookiesConfig: { cookieBehavior: string };
    };
    expect(params.queryStringsConfig.queryStringBehavior).toBe("all");
    expect(params.cookiesConfig.cookieBehavior).toBe("none");
  });

  it("requires no signature and runs no signed-out redirect, only the own-address refusal", () => {
    const behavior = behaviorFor("/public-shares/*") as CacheBehavior & {
      functionAssociations?: unknown[];
    };
    expect(behavior.trustedKeyGroups ?? []).toEqual([]);
    expect(behavior.functionAssociations).toEqual([
      { eventType: "viewer-request", functionArn: "arn:fake:main-address-only" },
    ]);
    const fn = created.find((r) => r.name === "main-address-only");
    expect(fn?.inputs.code).toBe(mainAddressOnlyFunctionCode({ ownAddressDomain: "" }));
  });

  it("leads each address that its function lets through to the cloud data server", () => {
    const routes = created
      .filter((r) => r.type.endsWith("apigatewayv2/route:Route"))
      .map((r) => r.inputs)
      .filter((r) => String(r.routeKey).includes("/public-shares/"));
    expect(routes.map((r) => r.routeKey)).toEqual(["ANY /public-shares/{path+}"]);
    expect(routes[0]!.authorizerId).toBeUndefined();
  });
});

describe("the page of a public link", () => {
  it("comes from the cloud data server first, and from the app when that has none", () => {
    const { originGroups, origins } = distribution.inputs as {
      originGroups: Array<{ originId: string; failoverCriteria: unknown; members: unknown }>;
      origins: Array<{ originId: string; domainName: string; originPath?: string }>;
    };
    expect(originGroups).toEqual([
      {
        originId: behaviorFor(LINK_PAGES)!.targetOriginId,
        // Never 429 or a failure, or a flood would go on to the app.
        failoverCriteria: { statusCodes: [404] },
        members: [{ originId: "public-link-pages" }, { originId: "api-gateway" }],
      },
    ]);
    const [pages, gateway] = ["public-link-pages", "api-gateway"].map(
      (id) => origins.find((o) => o.originId === id)!,
    );
    // The app gets the same address, and both see CloudFront's origin header.
    expect(pages).toEqual({
      ...gateway,
      originId: "public-link-pages",
      originPath: "/public-link-pages",
    });
    const route = created.find((r) => r.inputs.routeKey === "ANY /public-link-pages/{path+}");
    expect(route?.inputs.authorizerId).toBeUndefined();
  });

  it("stays at the edge for a minute, and forwards no cookie, no header and no sign-in", () => {
    const behavior = behaviorFor(LINK_PAGES) as CacheBehavior & {
      cachedMethods: string[];
      functionAssociations: unknown[];
    };
    expect(behavior.cachePolicyId).toBe(behaviorFor("/public-shares/*")!.cachePolicyId);
    expect(behavior.originRequestPolicyId).toBeUndefined();
    expect(behavior.trustedKeyGroups ?? []).toEqual([]);
    // CloudFront asks the second origin only when OPTIONS is a cached method.
    expect(behavior.cachedMethods).toEqual(["GET", "HEAD", "OPTIONS"]);
    expect(behavior.functionAssociations).toEqual([
      { eventType: "viewer-request", functionArn: "arn:fake:app-asset-host" },
    ]);
  });

  it("is a path of exactly one length, so an app's other addresses stay where they are", () => {
    const glob = LINK_PAGES.replace("*", ".*").replaceAll("?", ".");
    const page = new RegExp(`^${glob}$`);
    expect(page.test(`/apps/photos/p/${"A".repeat(22)}`)).toBe(true);
    for (const path of ["/apps/photos/p/x", `/apps/photos/p/${"A".repeat(22)}/`, "/apps/photos/"]) {
      expect(page.test(path), path).toBe(false);
    }
  });
});

describe("the address map and the host rules (STA-95, STA-409)", () => {
  // CLOUD-SETUP-380: an update of a stack that held the store deletes it.
  it("declares no KeyValueStore, and names the distribution whose functions carry the map", () => {
    expect(created.filter((r) => /keyvaluestore/i.test(r.type))).toEqual([]);
    expect(programOutputs).not.toHaveProperty("ownAddressStoreArn");
    expect(programOutputs.distributionId).toBe("starkeep-cdn-id");
  });

  it("runs the router on the default behavior and the asset check on both build-file behaviors", () => {
    expect(
      (defaultBehavior as CacheBehavior & { functionAssociations: unknown[] }).functionAssociations,
    ).toEqual([{ eventType: "viewer-request", functionArn: "arn:fake:signed-out-redirect" }]);
    for (const pattern of ["/apps/*/_immutable/*", "/apps/*/_static/*"]) {
      const b = behaviorFor(pattern) as CacheBehavior & { functionAssociations: unknown[] };
      expect(b.functionAssociations, pattern).toEqual([
        { eventType: "viewer-request", functionArn: "arn:fake:app-asset-host" },
      ]);
    }
  });

  it("builds the two functions from the registry's rows, with no store association", () => {
    const opts = { ownAddressDomain: "" };
    const router = created.find((r) => r.name === "signed-out-redirect")!;
    const assets = created.find((r) => r.name === "app-asset-host")!;
    expect(router.inputs.keyValueStoreAssociations).toBeUndefined();
    expect(assets.inputs.keyValueStoreAssociations).toBeUndefined();
    const map = buildAddressMap(ctx.ownAddressRows!, "", Math.floor(Date.now() / 1000));
    expect(map.shared).toEqual(["chess", "dice"]);
    expect(Object.keys(map.moved)).toEqual(["chess"]);
    expect(router.inputs.code).toBe(edgeRouterFunctionCode(map, opts));
    expect(assets.inputs.code).toBe(appAssetHostFunctionCode(map, opts));
    expect(router.inputs.name).toBe("starkeep-signed-out-redirect");
    expect(assets.inputs.name).toBe("starkeep-app-asset-host");
  });
});

describe("every way from the edge to the gateway", () => {
  // A browser's offline copy reads the code of a refusal from its body.
  it("passes the cloud's own refusals on unchanged (ACCESS-1250)", () => {
    expect(distribution.inputs.customErrorResponses ?? []).toEqual([]);
  });

  interface Way extends CacheBehavior {
    functionAssociations?: { eventType: string; functionArn: string }[];
  }

  /** Each behavior whose origin, or an origin of its group, is not a bucket. */
  function waysToGateway(): Way[] {
    const { origins, originGroups = [] } = distribution.inputs as {
      origins: { originId: string; originAccessControlId?: string }[];
      originGroups?: { originId: string; members: { originId: string }[] }[];
    };
    const leads = (id: string): boolean => {
      const group = originGroups.find((g) => g.originId === id);
      if (group) return group.members.some((m) => leads(m.originId));
      return origins.find((o) => o.originId === id)!.originAccessControlId === undefined;
    };
    return [defaultBehavior, ...orderedBehaviors].filter((b) => leads(b.targetOriginId));
  }

  it("answers 404 to an address that holds a step up (ACCESS-1170) or is too long (ACCESS-1175)", async () => {
    const ways = waysToGateway();
    expect(ways).toContain(defaultBehavior);
    expect(ways).toContain(behaviorFor("/public-shares/*"));
    for (const way of ways) {
      const pattern = way.pathPattern ?? "/*";
      const viewer = way.functionAssociations?.find((f) => f.eventType === "viewer-request");
      const fn = created.find((r) => viewer?.functionArn === `arn:fake:${r.name}`);
      expect(fn, `${pattern} runs a function on each request`).toBeDefined();
      const handler = loadFunction(fn!.inputs.code as string);
      const tooLong = "x".repeat(ADDRESS_LENGTH_LIMIT);
      for (const segment of [...STEP_UPS, ...STEP_UPS_BEHIND_A_BROKEN_LETTER, tooLong]) {
        for (const inside of [
          `x/${segment}/x`,
          `x/file/${segment}`,
          `x/_static/${segment}/x`,
          `x/_immutable/${segment}`,
        ]) {
          const uri = pattern.replaceAll("?", "A").replace("*", () => inside);
          const request = cfRequest(uri, { host: "d111.cloudfront.net" });
          expect(outcome(await handler({ request })), uri).toBe(404);
        }
      }
    }
  });
});

describe("every CloudFront function", () => {
  const functions = () => created.filter((r) => r.type.endsWith("cloudfront/function:Function"));

  it("keeps every await out of a call's arguments, which CloudFront refuses", () => {
    expect(functions().map((r) => r.name)).toEqual(
      expect.arrayContaining([
        "signed-out-redirect",
        "app-asset-host",
        "main-address-only",
        "common-data-file-path",
        "common-data-headers",
        "site-paths",
        "site-headers",
      ]),
    );
    for (const fn of functions()) {
      expect(awaitsInArguments(fn.inputs.code as string), fn.name).toEqual([]);
    }
  });
});

describe("the frame header (ACCESS-247)", () => {
  const policy = () =>
    created.find((r) => r.type.endsWith("cloudfront/responseHeadersPolicy:ResponseHeadersPolicy"));

  it("tells browsers to show a page only inside a frame from its own address, and keeps a stricter header the origin sends", () => {
    expect(policy()?.inputs.name).toBe("starkeep-frame-options");
    expect(policy()?.inputs.securityHeadersConfig).toEqual({
      frameOptions: { frameOption: "SAMEORIGIN", override: false },
    });
  });

  it("sets it on every behavior that can answer a page, and not on the signed file bytes", () => {
    const id = "starkeep-frame-options-id";
    const withPolicy = (b: CacheBehavior | undefined) =>
      (b as CacheBehavior & { responseHeadersPolicyId?: string }).responseHeadersPolicyId;
    expect(withPolicy(defaultBehavior)).toBe(id);
    for (const pattern of [
      "/apps/*/_immutable/*",
      "/apps/*/_static/*",
      "/public-shares/*",
      LINK_PAGES,
    ]) {
      expect(withPolicy(behaviorFor(pattern)), pattern).toBe(id);
    }
    expect(withPolicy(behaviorFor("common-data/*"))).toBeUndefined();
  });
});

describe("common-data/* — Part B signed common-data bytes", () => {
  it("requires CloudFront-signed requests from the key group", () => {
    const behavior = behaviorFor("common-data/*");
    expect(behavior).toBeDefined();
    // No trusted key group ⇒ the S3 origin is openly readable through the edge.
    expect(behavior!.trustedKeyGroups?.length).toBeGreaterThan(0);
  });

  it("keys the cache on the path and the download name alone, or the edge never hits", () => {
    // The signed-URL params (Expires/Signature/Key-Pair-Id) are validated by
    // CloudFront and then dropped from the cache key, so a freshly-signed URL
    // for an already-cached path still hits. `queryStringBehavior: "all"` would
    // keep every response correct and make Part B pointless — no test that only
    // re-fetches one signed URL can tell the difference, so assert it here.
    // The two allowed parameters pin a public direct link's type and name its
    // download, and no other shared URL carries them.
    const behavior = behaviorFor("common-data/*")!;
    const policy = created.find(
      (r) =>
        r.type.endsWith("cloudfront/cachePolicy:CachePolicy") &&
        `${r.name}-id` === behavior.cachePolicyId,
    );
    expect(policy, "common-data/* must use the custom path-keyed cache policy").toBeDefined();

    const params = policy!.inputs.parametersInCacheKeyAndForwardedToOrigin as {
      queryStringsConfig: { queryStringBehavior: string; queryStrings?: { items: string[] } };
      headersConfig: { headerBehavior: string };
      cookiesConfig: { cookieBehavior: string };
    };
    expect(params.queryStringsConfig).toEqual({
      queryStringBehavior: "whitelist",
      queryStrings: { items: ["response-content-type", "response-content-disposition"] },
    });
    // Headers/cookies in the cache key would fragment it the same way.
    expect(params.headersConfig.headerBehavior).toBe("none");
    expect(params.cookiesConfig.cookieBehavior).toBe("none");
  });

  it("runs the shard-inserting function on viewer request, and only the headers function after it", () => {
    // CloudFront checks the signature against the viewer's URI before a
    // viewer-request function runs, so the rewrite cannot widen what a
    // signature reaches. Any other request stage would need a new argument
    // (STA-118). The viewer-response function only adds headers (SHARED-441).
    const behavior = behaviorFor("common-data/*") as CacheBehavior & {
      functionAssociations?: Array<{ eventType: string; functionArn: string }>;
    };
    const fn = created.find(
      (r) => r.type.endsWith("cloudfront/function:Function") && r.name === "common-data-file-path",
    );
    expect(fn?.inputs.code).toBe(commonDataFilePathFunctionCode({ ownAddressDomain: "" }));
    expect(behavior.functionAssociations).toEqual([
      { eventType: "viewer-request", functionArn: "arn:fake:common-data-file-path" },
      { eventType: "viewer-response", functionArn: "arn:fake:common-data-headers" },
    ]);
  });

  it("sends nosniff and a sandbox on every file but video and audio, through the headers function (SHARED-441, SHARED-442)", () => {
    const fn = created.find(
      (r) => r.type.endsWith("cloudfront/function:Function") && r.name === "common-data-headers",
    );
    expect(fn?.inputs.name).toBe("starkeep-common-data-headers");
    expect(fn?.inputs.runtime).toBe("cloudfront-js-2.0");
    expect(fn?.inputs.code).toBe(COMMON_DATA_HEADERS_FUNCTION_CODE);
    const others = [defaultBehavior, ...orderedBehaviors].filter(
      (b) => b.pathPattern !== "common-data/*",
    ) as Array<CacheBehavior & { functionAssociations?: Array<{ functionArn: string }> }>;
    for (const b of others) {
      expect(
        (b.functionAssociations ?? []).map((a) => a.functionArn),
        b.pathPattern ?? "default",
      ).not.toContain("arn:fake:common-data-headers");
    }
  });

  it("is the only behavior that runs the shard-inserting function", () => {
    const others = [defaultBehavior, ...orderedBehaviors].filter(
      (b) => b.pathPattern !== "common-data/*",
    ) as Array<CacheBehavior & { functionAssociations?: Array<{ functionArn: string }> }>;
    for (const b of others) {
      expect(
        (b.functionAssociations ?? []).map((a) => a.functionArn),
        b.pathPattern ?? "default",
      ).not.toContain("arn:fake:common-data-file-path");
    }
  });

  it("is the ONLY path that routes to the S3 files origin", () => {
    // Part B's blast-radius argument is structural: apps/* private bytes are
    // unreachable through the distribution because no behavior routes there.
    const filesOriginId = "common-data-files-s3";
    const toFiles = [defaultBehavior, ...orderedBehaviors].filter(
      (b) => b.targetOriginId === filesOriginId,
    );
    expect(toFiles).toHaveLength(1);
    expect(toFiles[0].pathPattern).toBe("common-data/*");
  });

  it("locks the S3 origin behind Origin Access Control", () => {
    const origins = distribution.inputs.origins as Array<{
      originId: string;
      originAccessControlId?: string;
    }>;
    const filesOrigin = origins.find((o) => o.originId === "common-data-files-s3");
    expect(filesOrigin?.originAccessControlId).toBeTruthy();
  });

  it("declares no s3OriginConfig, which every refresh would drop and every install restore", () => {
    const origins = distribution.inputs.origins as Array<Record<string, unknown>>;
    const filesOrigin = origins.find((o) => o.originId === "common-data-files-s3");
    expect(filesOrigin).not.toHaveProperty("s3OriginConfig");
  });
});

describe("files bucket policy — the distribution can only ever read common-data/*", () => {
  it("scopes the CloudFront Allow to common-data/* under the distribution's SourceArn", () => {
    const bucketPolicy = created.find(
      (r) => r.type.endsWith("s3/bucketPolicy:BucketPolicy") && r.name === "starkeep-files-policy",
    );
    expect(bucketPolicy).toBeDefined();

    const doc = JSON.parse(bucketPolicy!.inputs.policy as string) as {
      Statement: Array<{
        Sid?: string;
        Effect: string;
        Resource: string | string[];
        Condition?: { StringEquals?: Record<string, string> };
      }>;
    };
    const allow = doc.Statement.find((s) => s.Sid === "AllowCloudFrontSharedRead");
    expect(allow).toBeDefined();
    expect(allow!.Effect).toBe("Allow");
    // The second, independent line of defense behind the behavior's path
    // pattern: even a mis-added apps/* behavior could not read apps/* bytes.
    expect(allow!.Resource).toMatch(/\/common-data\/\*$/);
    expect(allow!.Condition?.StringEquals?.["AWS:SourceArn"]).toBeTruthy();
  });
});

describe("stack outputs", () => {
  it("exports publicBaseUrl as the distribution domain (the browser-facing base)", () => {
    expect(programOutputs.publicBaseUrl).toBe(`https://${distribution.name}.cloudfront.net`);
  });

  it("still exports apiGatewayUrl — server-to-server traffic stays off the edge", () => {
    expect(programOutputs.apiGatewayUrl).toMatch(/^https:\/\/mockapi\.execute-api\./);
  });
});

describe("the origin split between CloudFront and the execute-api hostname", () => {
  const byType = (suffix: string) => created.filter((r) => r.type.endsWith(suffix));

  it("marks every request CloudFront forwards to the gateway with the origin header", () => {
    const origins = distribution.inputs.origins as Array<{
      originId: string;
      customHeaders?: Array<{ name: string; value: string }>;
    }>;
    const gateway = origins.find((o) => o.originId === "api-gateway")!;
    const header = gateway.customHeaders?.find((h) => h.name === "x-starkeep-origin");
    expect(header?.value).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(origins.find((o) => o.originId === "public-link-pages")!.customHeaders).toEqual(
      gateway.customHeaders,
    );
    // Only the gateway's origins: the S3 origins never see app traffic.
    for (const o of origins.filter((o) => o.originId.endsWith("-s3"))) {
      expect(o.customHeaders ?? []).toEqual([]);
    }
  });

  it("gives the session, origin and delegated authorizers the same origin secret", () => {
    const origins = distribution.inputs.origins as Array<{
      originId: string;
      customHeaders?: Array<{ name: string; value: string }>;
    }>;
    const secret = origins.find((o) => o.originId === "api-gateway")!.customHeaders![0]!.value;
    const fns = byType("lambda/function:Function").filter((r) => /authorizer$/.test(r.name));
    expect(fns.map((f) => f.name).sort()).toEqual([
      "delegated-authorizer",
      "origin-authorizer",
      "session-authorizer",
    ]);
    for (const fn of fns) {
      const env = (fn.inputs.environment as { variables: Record<string, string> }).variables;
      expect(env.STARKEEP_ORIGIN_SECRET, fn.name).toBe(secret);
    }
  });

  it("keys the origin authorizer on the header alone, and the delegated one per route", () => {
    const authorizers = byType("apigatewayv2/authorizer:Authorizer");
    // A session decision cached for a CloudFront request must not answer for
    // the same cookie sent straight to the execute-api hostname.
    // Nor for the same cookie on another kind of host, or from another site's
    // page: the decision depends on both (STA-95).
    expect(authorizers.find((a) => a.name === "session-cookie")!.inputs.identitySources).toEqual([
      "$request.header.Cookie",
      "$request.header.x-starkeep-origin",
      "$request.header.x-starkeep-host-mode",
      "$request.header.x-starkeep-fetch-context",
    ]);
    const origin = authorizers.find((a) => a.name === "origin-header")!;
    expect(origin.inputs.identitySources).toEqual(["$request.header.x-starkeep-origin"]);
    const delegated = authorizers.find((a) => a.name === "delegation-token")!;
    expect(delegated.inputs.identitySources).toEqual([
      "$request.header.Authorization",
      "$request.header.x-starkeep-origin",
      "$context.routeKey",
    ]);
  });

  it("serves the consent and connections pages with no gateway authorizer", () => {
    const routes = byType("apigatewayv2/route:Route").map((r) => r.inputs);
    for (const key of [
      "GET /connect",
      "POST /connect/approve",
      "GET /connect/callback",
      "GET /connect/jwks.json",
      "GET /connections",
      "POST /connections/{id}/revoke",
    ]) {
      const route = routes.find((r) => r.routeKey === key);
      expect(route, key).toBeDefined();
      expect(route!.authorizerId, key).toBeUndefined();
    }
  });

  it("serves OAuth discovery, authorization and tokens with no gateway authorizer", () => {
    const routes = byType("apigatewayv2/route:Route").map((r) => r.inputs);
    for (const key of [
      "GET /.well-known/oauth-protected-resource/apps/{appId}/{path+}",
      "GET /.well-known/oauth-authorization-server",
      "GET /connect/authorize",
      "POST /connect/authorize/approve",
      "POST /connect/token",
    ]) {
      const route = routes.find((r) => r.routeKey === key);
      expect(route, key).toBeDefined();
      expect(route!.authorizerId, key).toBeUndefined();
    }
  });

  it("throttles the anonymous OAuth routes and the public links below the stage-wide limit", () => {
    const [stage] = byType("apigatewayv2/stage:Stage");
    expect(stage!.inputs.defaultRouteSettings).toMatchObject({
      throttlingRateLimit: 50,
      throttlingBurstLimit: 100,
    });
    expect(stage!.inputs.routeSettings).toEqual(
      [
        "GET /.well-known/oauth-protected-resource/apps/{appId}/{path+}",
        "GET /connect/authorize",
        "POST /connect/authorize/approve",
        "POST /connect/token",
        "POST /connect/job/approve",
        // One route for every address of a link, because the gateway counts each alone.
        "ANY /public-shares/{path+}",
        "ANY /public-link-pages/{path+}",
      ].map((routeKey) => ({ routeKey, throttlingRateLimit: 5, throttlingBurstLimit: 10 })),
    );
  });

  it("exports both authorizers and the signing key for the installer", () => {
    expect(programOutputs.originAuthorizerId).toBe("origin-header-id");
    expect(programOutputs.delegatedAuthorizerId).toBe("delegation-token-id");
    expect(programOutputs.delegationSigningPrivateKey).toMatch(/^mock-private-key-/);
  });
});
