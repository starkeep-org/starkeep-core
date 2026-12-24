/**
 * Adversarial tests for the CloudFront common-data file signing chokepoint
 * (signCommonDataCloudFrontUrl) and the parseObjectKey hardening behind it.
 *
 * With Part B, the per-app IAM ceiling is gone from the common-data read path, so
 * this in-process chokepoint is the ONLY per-request defense before a URL is
 * signed. These tests treat the key as adversarial input — foreign categories,
 * apps/* and unknown namespaces, path traversal, encoding tricks, case
 * variants, and malformed segments — not just the happy path.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import type { AccessGrants } from "../src/access-enforcer.js";
import type { BrokerSubject } from "../src/api-handler.js";
import { testScope } from "./test-scope.js";

/** A subject acting for user `u1`. */
function as(appId: string): BrokerSubject {
  return { appId, libraryId: testScope(appId, "u1").libraryId, commonData: true, reaches: "own" };
}

const ssmMock = mockClient(SSMClient);

const cfKeyPair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const CF_DOMAIN = "dtestcdn.cloudfront.net";
const CF_KEY_PAIR_ID = "KTESTPAIR";
const CF_SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";

type HandlerModule = typeof import("../src/api-handler.js");
let signCommonDataCloudFrontUrl: HandlerModule["signCommonDataCloudFrontUrl"];

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = CF_SIGNING_PARAM;
  // No config cache, so every signing reads SSM and a test can tell from the
  // mock's calls whether a refusal came before the read.
  process.env.HMAC_CACHE_TTL_MS = "0";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const mod = await import("../src/api-handler.js");
  signCommonDataCloudFrontUrl = mod.signCommonDataCloudFrontUrl;
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({
    Parameter: {
      Value: JSON.stringify({
        keyPairId: CF_KEY_PAIR_ID,
        domain: CF_DOMAIN,
        privateKey: cfKeyPair.privateKey,
      }),
    },
  });
});

function grants(
  overrides: Partial<{
    readableCategories: string[];
    writableCategories: string[];
    allAccess: boolean;
  }> = {},
): AccessGrants {
  return {
    readableTypes: new Set(),
    writableTypes: new Set(),
    readableCategories: new Set(overrides.readableCategories ?? []),
    writableCategories: new Set(overrides.writableCategories ?? []),
    writableMetadataCategories: new Set(),
    allAccess: overrides.allAccess ?? false,
  };
}

/** A 64-hex content hash that starts with `prefix`. */
const hashFrom = (prefix: string) => prefix.padEnd(64, "0");
const AB_HASH = hashFrom("abc123def456");

describe("signCommonDataCloudFrontUrl — happy path", () => {
  it("signs the shard-less URL of a well-formed common-data key the caller can read", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      `common-data/u1/image/ab/${AB_HASH}`,
      grants({ readableCategories: ["image"] }),
      3600,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const url = new URL(res.url);
    expect(`${url.origin}${url.pathname}`).toBe(
      `https://${CF_DOMAIN}/common-data/u1/image/${AB_HASH}`,
    );
    expect(res.url).toContain("Signature=");
    expect(res.url).toContain(`Key-Pair-Id=${CF_KEY_PAIR_ID}`);
    expect(res.url).toContain("Expires=");
  });

  it("lets an allAccess (Drive) caller sign any category", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("starkeep-drive"),
      `common-data/u1/audio/cd/${hashFrom("cd")}`,
      grants({ allAccess: true }),
      3600,
    );
    expect(res.ok).toBe(true);
  });
});

// STA-118. Ad blockers block a path segment like `/ad/`, and the key's shard
// is a two-character segment. Checking every shard value proves no signed URL
// carries one, whatever the hash.
describe("signCommonDataCloudFrontUrl — no shard in the URL", () => {
  it("signs a path with no shard segment for all 256 shards", async () => {
    for (let i = 0; i < 256; i++) {
      const shard = i.toString(16).padStart(2, "0");
      const res = await signCommonDataCloudFrontUrl(
        as("photos"),
        `common-data/u1/image/${shard}/${hashFrom(shard)}`,
        grants({ readableCategories: ["image"] }),
        3600,
      );
      if (!res.ok) throw new Error(`shard ${shard}: ${res.message}`);
      // ["", "common-data", user, category, hash]. The fixture's user segment is
      // short, and a real one is a Cognito UUID, so only the rest is checked.
      const segments = new URL(res.url).pathname.split("/");
      expect(segments).toHaveLength(5);
      expect(segments.slice(3).every((s) => s.length !== 2)).toBe(true);
    }
  });

  it.each([
    ["a hash that is not 64 hex characters", "common-data/u1/image/ab/abc123"],
    ["a shard that disagrees with the hash", `common-data/u1/image/zz/${AB_HASH}`],
  ])("400s %s without reading the signing config", async (_label, key) => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      key,
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(ssmMock.calls()).toHaveLength(0);
  });
});

describe("signCommonDataCloudFrontUrl — grant enforcement", () => {
  it("403s a category the caller cannot read", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      "common-data/u1/audio/ab/abc123",
      grants({ readableCategories: ["image"] }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 403 });
  });

  it("does not reach the signer when the grant check fails (SSM never read)", async () => {
    await signCommonDataCloudFrontUrl(
      as("photos"),
      "common-data/u1/audio/ab/abc123",
      grants({ readableCategories: ["image"] }),
      3600,
    );
    expect(ssmMock.calls()).toHaveLength(0);
  });
});

describe("signCommonDataCloudFrontUrl — user confinement", () => {
  it("403s another user's key, even for an allAccess caller, without reaching the signer", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("starkeep-drive"),
      "common-data/u2/image/ab/abc123",
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 403 });
    expect(ssmMock.calls()).toHaveLength(0);
  });

  it("400s a key in the old layout, which names no user", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("starkeep-drive"),
      "common-data/image/ab/abc123",
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
  });
});

describe("signCommonDataCloudFrontUrl — namespace confinement", () => {
  it("400s an apps/* key even for its owner (CloudFront never serves apps/*)", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      "apps/photos/u1/syncable/files/thumb.png",
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(ssmMock.calls()).toHaveLength(0);
  });

  it.each([
    "private/photos/x",
    "",
    "common-dataish/u1/image/ab/hash",
    "common-data",
    "common-data/u1/",
    // The prefix before the common data layout.
    `shared/u1/image/ab/${AB_HASH}`,
  ])("400s the unknown/short namespace %j", async (key) => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      key,
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false });
    if (res.ok) throw new Error("expected rejection");
    expect(res.status).toBe(400);
  });
});

describe("signCommonDataCloudFrontUrl — path traversal & encoding", () => {
  it.each([
    // ".." segments that a client/edge would normalize into a different key
    "common-data/u1/image/../audio/abc123",
    "common-data/u1/../apps/photos/syncable/x",
    "common-data/u1/image/ab/../../audio/ab/hash",
    "common-data/u1/..",
    // encoded slash / percent-escapes (key arrives already decoded, so a
    // residual %2f is a literal % that must be rejected)
    "common-data/u1/image/ab/ha%2fsh",
    "common-data/u1/image/%2e%2e/hash",
    // embedded extra slash → wrong segment count
    "common-data/u1/image/ab/cd/hash",
    // whitespace / control chars
    "common-data/u1/image/ab/ab cd",
    "common-data/u1/image/ab/ab\thash",
    "common-data/u1/image/ab/ab\nhash",
  ])("rejects the adversarial key %j (allAccess grant — pure key defense)", async (key) => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      key,
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false });
    if (res.ok) throw new Error("expected rejection");
    expect(res.status).toBe(400);
    // Nothing that fails the key check should ever reach the signer.
    expect(ssmMock.calls()).toHaveLength(0);
  });

  it("rejects an uppercase category even if the lowercase form is granted (no case-bypass)", async () => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      "common-data/u1/IMAGE/ab/abc123",
      grants({ readableCategories: ["image"] }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
  });

  it.each([
    "common-data/u1/image//abc123", // empty shard
    "common-data/u1/image/ab/", // empty hash
    "common-data/u1//ab/abc123", // empty category
    "common-data/u1/image/hash", // three segments
  ])("400s malformed/empty-segment key %j", async (key) => {
    const res = await signCommonDataCloudFrontUrl(
      as("photos"),
      key,
      grants({ allAccess: true }),
      3600,
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
  });
});
