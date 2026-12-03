/**
 * An app's own CloudFront distribution under Pulumi's runtime mocks (STA-95
 * PR 6): the behaviors, origins and tags that the edge rules and the IAM tag
 * conditions rest on.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as pulumi from "@pulumi/pulumi";
import { unwrapSecrets } from "./pulumi-secrets";
import {
  MANAGED_ALL_VIEWER_EXCEPT_HOST,
  MANAGED_CACHING_DISABLED,
  MANAGED_CACHING_OPTIMIZED,
  buildOwnDistributionProgram,
  ownDistributionComment,
} from "../src/builtin-programs/own-distribution-program";

interface Created {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}
const created: Created[] = [];

pulumi.runtime.setMocks(
  {
    newResource(args) {
      created.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) });
      return {
        id: "E222DICE",
        state: { ...args.inputs, domainName: "d222dice.cloudfront.net" },
      };
    },
    call(args) {
      return args.inputs;
    },
  },
  "starkeep-test-project",
  "sk-address-dice",
  false,
);

interface Behavior {
  pathPattern?: string;
  targetOriginId: string;
  cachePolicyId: string;
  originRequestPolicyId?: string;
  responseHeadersPolicyId?: string;
  functionAssociations: { eventType: string; functionArn: string }[];
  trustedKeyGroups?: unknown;
}

let dist: Created;
let outputs: Record<string, unknown>;

beforeAll(async () => {
  const out = await buildOwnDistributionProgram({
    stackPrefix: "sk",
    appId: "dice",
    region: "us-west-2",
    accountId: "111122223333",
    parts: { routerArn: "arn:router", oacId: "oac1", frameOptionsPolicyId: "rhp1" },
    gatewayHost: "gw123.execute-api.us-west-2.amazonaws.com",
    originSecret: "s3cret",
  })();
  outputs = {};
  for (const [k, v] of Object.entries(out)) {
    outputs[k] = await new Promise((r) => (v as pulumi.Output<unknown>).apply(r));
  }
  dist = created.find((r) => r.type === "aws:cloudfront/distribution:Distribution")!;
});

describe("an app's own distribution", () => {
  it("creates one distribution and nothing else", () => {
    expect(created.map((r) => r.type)).toEqual(["aws:cloudfront/distribution:Distribution"]);
  });

  it("carries the tags the IAM grants test, and the comment teardown finds", () => {
    expect(dist.inputs.tags).toEqual({
      "starkeep:managed": "true",
      "starkeep:stackPrefix": "sk",
      "starkeep:ownAddressApp": "dice",
    });
    expect(dist.inputs.comment).toBe("sk own address: dice");
    expect(ownDistributionComment("sk", "dice")).toBe("sk own address: dice");
  });

  it("sends the origin secret to the gateway, and reads build files through the platform's OAC", () => {
    const origins = dist.inputs.origins as {
      originId: string;
      domainName: string;
      customHeaders?: { name: string; value: string }[];
      originAccessControlId?: string;
    }[];
    expect(origins.map((o) => o.originId)).toEqual(["api-gateway", "app-assets-s3"]);
    expect(origins[0]).toMatchObject({
      domainName: "gw123.execute-api.us-west-2.amazonaws.com",
      customHeaders: [{ name: "x-starkeep-origin", value: "s3cret" }],
    });
    expect(origins[1]).toMatchObject({
      domainName: "sk-app-assets-111122223333-us-west-2.s3.us-west-2.amazonaws.com",
      originAccessControlId: "oac1",
    });
  });

  it("caches the app's build files and nothing else, and runs the router on every behavior", () => {
    const ordered = dist.inputs.orderedCacheBehaviors as Behavior[];
    expect(ordered.map((b) => b.pathPattern)).toEqual([
      "/apps/dice/_immutable/*",
      "/apps/dice/_static/*",
    ]);
    for (const b of ordered) {
      expect(b).toMatchObject({
        targetOriginId: "app-assets-s3",
        cachePolicyId: MANAGED_CACHING_OPTIMIZED,
        responseHeadersPolicyId: "rhp1",
      });
    }
    const fallback = dist.inputs.defaultCacheBehavior as Behavior;
    expect(fallback).toMatchObject({
      targetOriginId: "api-gateway",
      cachePolicyId: MANAGED_CACHING_DISABLED,
      originRequestPolicyId: MANAGED_ALL_VIEWER_EXCEPT_HOST,
      responseHeadersPolicyId: "rhp1",
    });
    for (const b of [...ordered, fallback]) {
      expect(b.functionAssociations).toEqual([
        { eventType: "viewer-request", functionArn: "arn:router" },
      ]);
      expect(b.trustedKeyGroups).toBeUndefined();
    }
  });

  it("has no shared-file, public-share or public-site behavior (CLOUD-RUN-081)", () => {
    const patterns = (dist.inputs.orderedCacheBehaviors as Behavior[]).map((b) => b.pathPattern);
    for (const p of ["shared/*", "/public-shares/*", "/sites/*"]) expect(patterns).not.toContain(p);
  });

  it("answers on its cloudfront.net name only, and leaves the wait to the installer", () => {
    expect(dist.inputs.aliases).toBeUndefined();
    expect(dist.inputs.viewerCertificate).toEqual({ cloudfrontDefaultCertificate: true });
    expect(dist.inputs.waitForDeployment).toBe(false);
    expect(dist.inputs.isIpv6Enabled).toBe(false);
    expect(outputs).toEqual({ host: "d222dice.cloudfront.net", distributionId: "E222DICE" });
  });
});
