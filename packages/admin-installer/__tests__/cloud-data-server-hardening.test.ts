/**
 * buildCloudDataServerProgram under Pulumi's runtime mocks — no cloud, no engine.
 * Asserts the data-protection hardening governed by ctx.ephemeral:
 *   - real installs (ephemeral=false) version + SSE-encrypt + block-public the
 *     files bucket, keep the destroy guard, and protect the DSQL cluster;
 *   - ephemeral e2e installs (ephemeral=true) skip all of that and make the
 *     bucket self-emptying so repeated teardown isn't wedged.
 */
import { DEFAULT_STAND_IN_STANDARDS, STAND_IN_CATEGORIES } from "@starkeep/protocol-primitives";
import { unwrapSecrets } from "./pulumi-secrets";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { buildCloudDataServerProgram } from "../src/builtin-programs/cloud-data-server-program";
import type { CloudDataServerProgramContext } from "../src/builtin-programs/cloud-data-server-program";
import {
  installCloudDataServer,
  isEphemeralInstall,
  EPHEMERAL_FLAG,
  type CloudDataServerInstallConfig,
} from "../src/builtin-installs";

interface CreatedResource {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const created: CreatedResource[] = [];

/**
 * Resource *options* — `protect` and friends — recorded separately.
 *
 * `setMocks` cannot see them: `MockResourceArgs` carries type, name, inputs,
 * provider and id, and nothing else. Options are the engine's business. A stack
 * transformation is the one hook that does see them, so protection is asserted
 * through that rather than not at all — and rather than through a test that
 * reads the source text and passes whenever the formatting is unchanged.
 */
const optionsByName = new Map<string, pulumi.ResourceOptions>();

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs): {
      id: string;
      state: Record<string, unknown>;
    } {
      created.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) });
      const extra: Record<string, unknown> = {};
      // The API Gateway's apiEndpoint is a computed output the mock must supply,
      // or the CloudFront origin-domain derivation (apiEndpoint.replace(...))
      // gets undefined. Real Pulumi always resolves it.
      if (args.type.endsWith("apigatewayv2/api:Api")) {
        extra.apiEndpoint = "https://mockapi.execute-api.us-east-2.amazonaws.com";
      }
      // CloudFront distribution's domainName feeds publicBaseUrl.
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
    call(args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  "starkeep-test-project",
  "starkeep-test-stack",
  // Non-preview: computed outputs (e.g. auroraHostname from cluster.identifier,
  // which the mock doesn't supply) resolve to known values instead of staying
  // "unknown", so the output-resolution loop in run() settles instead of hanging.
  false,
);

// FileArchive(ctx.distZipPath) is resolved when the Lambda registers; a real
// directory is a valid archive source, so an empty temp dir keeps mocks happy.
const distZipPath = mkdtempSync(join(tmpdir(), "cds-dist-"));

function makeCtx(
  ephemeral: boolean,
  overrides: Partial<CloudDataServerProgramContext> = {},
): CloudDataServerProgramContext {
  return {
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
    ephemeral,
    costReport: true,
    ...overrides,
  };
}

async function run(
  ephemeral: boolean,
  overrides: Partial<CloudDataServerProgramContext> = {},
): Promise<Record<string, unknown>> {
  let outputs: Record<string, unknown> = {};
  // Inside a stack, because `registerStackTransformation` needs a root resource
  // to attach to — and the transformation is the only hook that sees resource
  // *options*, which is where `protect` lives.
  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation((args) => {
      optionsByName.set(args.name, args.opts);
      return undefined;
    });
    outputs = await buildProgram(ephemeral, overrides);
    return {};
  });
  return outputs;
}

async function buildProgram(
  ephemeral: boolean,
  overrides: Partial<CloudDataServerProgramContext> = {},
): Promise<Record<string, unknown>> {
  const outputs = await buildCloudDataServerProgram(makeCtx(ephemeral, overrides))();
  // Force resolution of every output so all resource registrations settle.
  for (const value of Object.values(outputs)) {
    if (pulumi.Output.isInstance(value)) {
      await new Promise((resolve) => (value as pulumi.Output<unknown>).apply(resolve));
    }
  }
  // A resource behind a long `dependsOn` chain can register after every
  // output has resolved. Wait until registrations stop arriving.
  for (let seen = -1; seen !== created.length; ) {
    seen = created.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return outputs;
}

const byTypeSuffix = (suffix: string): CreatedResource[] =>
  created.filter((r) => r.type.endsWith(suffix));

const filesBucket = (): CreatedResource =>
  byTypeSuffix("s3/bucketV2:BucketV2").find((r) => r.name === "starkeep-files")!;
const billingBucket = (): CreatedResource =>
  byTypeSuffix("s3/bucketV2:BucketV2").find((r) => r.name === "starkeep-billing")!;
const dsqlCluster = (): CreatedResource => byTypeSuffix("dsql/cluster:Cluster")[0];
const versioning = (): CreatedResource[] => byTypeSuffix("bucketVersioningV2:BucketVersioningV2");
const sse = (): CreatedResource[] =>
  byTypeSuffix(
    "bucketServerSideEncryptionConfigurationV2:BucketServerSideEncryptionConfigurationV2",
  );
const pab = (): CreatedResource[] =>
  byTypeSuffix("bucketPublicAccessBlock:BucketPublicAccessBlock");
const objectLockConfig = (): CreatedResource[] =>
  byTypeSuffix("bucketObjectLockConfigurationV2:BucketObjectLockConfigurationV2");
const lifecycle = (): CreatedResource[] =>
  byTypeSuffix("bucketLifecycleConfigurationV2:BucketLifecycleConfigurationV2");
const bucketNotification = (): CreatedResource[] =>
  byTypeSuffix("s3/bucketNotification:BucketNotification");
const lambdaPermissions = (): CreatedResource[] => byTypeSuffix("lambda/permission:Permission");
const intelligentTiering = (): CreatedResource[] =>
  byTypeSuffix("bucketIntelligentTieringConfiguration:BucketIntelligentTieringConfiguration");

beforeEach(() => {
  created.length = 0;
  optionsByName.clear();
});

describe("the Lambda runtime", () => {
  it("runs every cloud data server function on Node 24", async () => {
    await buildProgram(false);
    const fns = byTypeSuffix("lambda/function:Function");
    // The broker and the session authorizer.
    expect(fns.length).toBeGreaterThanOrEqual(2);
    for (const fn of fns) expect(fn.inputs.runtime, fn.name).toBe("nodejs24.x");
  });
});

describe("isEphemeralInstall is fail-safe — a real install can't be marked ephemeral by accident", () => {
  it("is false for an empty argv (the real-user admin-web spawn passes no --ephemeral)", () => {
    expect(isEphemeralInstall([])).toBe(false);
  });

  it("is false for the real-user spawn's actual argv", () => {
    // Mirrors admin-web's fixed spawn args (route.ts) — no --ephemeral present.
    expect(isEphemeralInstall(["--non-interactive"])).toBe(false);
  });

  it("is true only when the explicit flag is present", () => {
    expect(isEphemeralInstall([EPHEMERAL_FLAG])).toBe(true);
    expect(isEphemeralInstall(["--non-interactive", EPHEMERAL_FLAG])).toBe(true);
  });

  it("is not triggered by look-alike tokens (no substring/env-style coercion)", () => {
    for (const tok of ["ephemeral", "--ephemeral=1", "--EPHEMERAL", "-ephemeral", "1", "true"]) {
      expect(isEphemeralInstall([tok]), tok).toBe(false);
    }
  });
});

describe("real installs (ephemeral=false) are hardened", () => {
  it("protects the DSQL cluster from deletion", async () => {
    await run(false);
    expect(dsqlCluster().inputs.deletionProtectionEnabled).toBe(true);
  });

  it("guards the files bucket against destroy-while-non-empty", async () => {
    await run(false);
    expect(filesBucket().inputs.forceDestroy).toBe(false);
  });

  it("guards the billing bucket against destroy-while-non-empty", async () => {
    await run(false);
    expect(billingBucket().inputs.forceDestroy).toBe(false);
  });

  it("enables versioning on the files bucket", async () => {
    await run(false);
    const v = versioning();
    expect(v).toHaveLength(1);
    expect((v[0].inputs.versioningConfiguration as { status: string }).status).toBe("Enabled");
  });

  it("keeps every earlier version of a file that all users of an app keep together (APP-DATA-775)", async () => {
    await run(false);
    expect((versioning()[0]!.inputs.versioningConfiguration as { status: string }).status).toBe(
      "Enabled",
    );
    type Rule = {
      filter?: { prefix?: string };
      noncurrentVersionExpiration?: unknown;
      expiration?: unknown;
    };
    const rules = lifecycle()[0]!.inputs.rules as Rule[];
    const deleting = rules.filter((r) => r.noncurrentVersionExpiration ?? r.expiration);
    expect(deleting).not.toEqual([]);
    const key = "apps/league/set-everyone/syncable/5b7a4d1e-0000-4000-8000-000000000001";
    for (const { filter } of deleting) {
      expect(filter?.prefix).toBeTruthy();
      expect(key.startsWith(filter!.prefix!)).toBe(false);
    }
  });

  it("asserts SSE-S3 (AES256) encryption at rest", async () => {
    await run(false);
    const e = sse();
    expect(e).toHaveLength(1);
    const rule = (
      e[0].inputs.rules as { applyServerSideEncryptionByDefault: { sseAlgorithm: string } }[]
    )[0];
    expect(rule.applyServerSideEncryptionByDefault.sseAlgorithm).toBe("AES256");
  });

  it("blocks all public access to the files bucket", async () => {
    await run(false);
    const p = pab();
    expect(p).toHaveLength(1);
    expect(p[0].inputs).toMatchObject({
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    });
  });

  // Object Lock can only be enabled at bucket creation. A bucket that ships
  // without the flag can never get it without an AWS Support request, so this
  // assertion guards a genuinely irreversible property.
  it("enables Object Lock on the files bucket", async () => {
    await run(false);
    expect(filesBucket().inputs.objectLockEnabled).toBe(true);
  });

  it("protects the files bucket and the DSQL cluster from replacement", async () => {
    // The guard against the 2026-08-02 incident. `objectLockEnabled` is
    // ForceNew, so on a stack whose bucket predates it the provider answers
    // "replace" rather than "error" — and S3's global namespace forces the
    // delete to go first. Every user file survived only because DeleteBucket
    // returned BucketNotEmpty.
    //
    // `protect` turns that plan into a planning-time failure. It is asserted
    // here because it is a property of the *deployment*, not of any input, and
    // nothing else in this suite would notice it being dropped.
    await run(false);
    expect(optionsByName.get("starkeep-files")?.protect).toBe(true);
    expect(optionsByName.get("starkeep-db")?.protect).toBe(true);
  });

  // The flag alone makes nothing undeletable. A bucket-level default retention
  // would: compliance retention can be extended but never reduced, so every
  // object written under a bucket default becomes permanently undeletable —
  // which would make rendition supersession impossible. Retention belongs per
  // object, on `archive` intent only, and that is a separate, later item.
  it("configures no bucket-level default retention", async () => {
    await run(false);
    expect(objectLockConfig()).toHaveLength(0);
  });
});

describe("the archive lifecycle rule (media plan item 18)", () => {
  // One rule moves objects, so the conjunction below is the only path into
  // Deep Archive. The others abort abandoned uploads and free the old layout.
  it("creates exactly one transition rule, beside the multipart and old-layout cleanups", async () => {
    await run(false);
    const configs = lifecycle();
    expect(configs).toHaveLength(1);
    const rules = configs[0]!.inputs.rules as Array<Record<string, unknown>>;
    expect(rules).toHaveLength(3);
    expect(rules.filter((r) => r.transitions !== undefined)).toHaveLength(1);
  });

  // A device keeps its upload id, and nothing can list in-progress uploads, so
  // only this rule stops abandoned parts from billing forever.
  it("aborts incomplete multipart uploads bucket-wide, and transitions nothing", async () => {
    await run(false);
    const rule = (lifecycle()[0]!.inputs.rules as Array<Record<string, unknown>>)[1]!;
    expect(rule).toMatchObject({
      status: "Enabled",
      filter: {},
      abortIncompleteMultipartUpload: { daysAfterInitiation: 7 },
    });
    expect(rule.transitions).toBeUndefined();
    expect(rule.expiration).toBeUndefined();
  });

  // The cleanup deletes originals under shared/, and the bucket keeps each
  // deleted version. Only this rule frees them, and nothing else it may touch.
  it("removes deleted files of the old layout after 30 days, and no other version (F52)", async () => {
    await run(false);
    const rules = lifecycle()[0]!.inputs.rules as Array<Record<string, unknown>>;
    const expiring = rules.filter((r) => r.noncurrentVersionExpiration !== undefined);
    expect(expiring).toEqual([
      expect.objectContaining({
        status: "Enabled",
        filter: { prefix: "shared/" },
        noncurrentVersionExpiration: { noncurrentDays: 30 },
        // Removes a delete marker once no version is left, never a file.
        expiration: { expiredObjectDeleteMarker: true },
      }),
    ]);
  });

  // Archiving is paused until the platform stabilizes (2026-10-17). A reinstall
  // must not quietly turn transitions back on.
  it("installs the rule disabled while archiving is paused", async () => {
    await run(false);
    const rule = (lifecycle()[0]!.inputs.rules as Array<Record<string, never>>)[0]!;
    expect(rule.status).toBe("Disabled");
  });

  // The conjunction is the whole safety argument. `intent=archive` alone would
  // freeze originals whose derived ladder does not exist yet — which is exactly
  // when the original is the only readable form of the record — and
  // `ladder=complete` alone would freeze things nobody asked to be slow.
  it("requires BOTH the intent tag and the ladder-complete tag", async () => {
    await run(false);
    const rule = (lifecycle()[0]!.inputs.rules as Array<Record<string, never>>)[0]!;
    const tags = (rule.filter as { and: { tags: Record<string, string> } }).and.tags;
    expect(tags["starkeep:intent"]).toBe("archive");
    expect(tags["starkeep:ladder"]).toBe("complete");
  });

  // Renditions are never tagged, so they cannot match this filter. Structural
  // ineligibility beats a rule that has to read a value the right way round.
  it("transitions only to Deep Archive, and only above the small-object floor", async () => {
    await run(false);
    const rule = (lifecycle()[0]!.inputs.rules as Array<Record<string, never>>)[0]!;
    const filter = rule.filter as { and: { objectSizeGreaterThan: number } };
    // Deep Archive bills a 40 KB per-object overhead and a 180-day minimum, so
    // below ~1 MB an archived object is both dearer and slower. Strictly worse.
    expect(filter.and.objectSizeGreaterThan).toBeGreaterThanOrEqual(1024 * 1024);
    // The same floor the platform's archiving decision applies per category;
    // a disagreement would tag objects the rule then ignores.
    for (const category of STAND_IN_CATEGORIES) {
      expect(DEFAULT_STAND_IN_STANDARDS[category].sizeFloorBytes).toBe(
        filter.and.objectSizeGreaterThan,
      );
    }
    const transitions = rule.transitions as Array<{ storageClass: string; days: number }>;
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.storageClass).toBe("DEEP_ARCHIVE");
    expect(transitions[0]!.days).toBeGreaterThan(0);
  });

  // The guarantee every `instant` write depends on. Intelligent-Tiering's
  // automatic tiers are all millisecond-latency; its ASYNCHRONOUS tiers
  // (ARCHIVE_ACCESS / DEEP_ARCHIVE_ACCESS) are not, and an object in one exists
  // and cannot be read. Enabling them would silently break `instant` for every
  // rendition in the library, with no code change anywhere to notice.
  //
  // Asserted as an absence, because the failure mode is somebody *adding* this
  // resource later to save money without realising what it costs.
  it("never configures Intelligent-Tiering's asynchronous archive tiers", async () => {
    await run(false);
    expect(intelligentTiering()).toHaveLength(0);
  });
});

describe("availability maintenance (media plan item 19b)", () => {
  // Without this subscription, `availability` reports whatever a record was
  // written as, forever — so an archived original still claims to be instantly
  // readable and the 409 protecting callers from a silent twelve-hour stall
  // never fires. The stored field would be decoration.
  it("subscribes the Lambda to the events that change readability", async () => {
    await run(false);
    const notifications = bucketNotification();
    expect(notifications).toHaveLength(1);
    // Two subscriptions: readability events on common-data blobs, and the inventory
    // manifest landing. Separate entries rather than one broad filter, because
    // a filter covering both would deliver every common-data object creation too.
    const fns = notifications[0]!.inputs.lambdaFunctions as Array<{
      events: string[];
      filterPrefix?: string;
    }>;
    expect(fns).toHaveLength(2);
    const shared = fns.find((f) => f.filterPrefix === "common-data/")!;
    expect(shared.events.sort()).toEqual([
      "s3:LifecycleTransition",
      "s3:ObjectRestore:Completed",
      "s3:ObjectRestore:Delete",
    ]);
  });

  // The one most easily forgotten. Without it an object reads as available
  // forever after a single restore — fine for a week, wrong for months, and
  // only discovered when someone opens it.
  it("subscribes to restore expiry, not just restore completion", async () => {
    await run(false);
    const fns = bucketNotification()[0]!.inputs.lambdaFunctions as Array<{
      events: string[];
      filterPrefix?: string;
    }>;
    expect(fns.find((f) => f.filterPrefix === "common-data/")!.events).toContain(
      "s3:ObjectRestore:Delete",
    );
  });

  // A newly written object is instant, which is already the default for a key
  // with no stored row. Subscribing would write a row per upload to record
  // something nothing needed told.
  it("does not subscribe to object creation", async () => {
    await run(false);
    const fns = bucketNotification()[0]!.inputs.lambdaFunctions as Array<{
      events: string[];
      filterPrefix?: string;
    }>;
    // The inventory subscription does use ObjectCreated, but only under its own
    // reserved prefix — the common-data blob subscription must not.
    expect(fns.find((f) => f.filterPrefix === "common-data/")!.events.join(",")).not.toContain(
      "ObjectCreated",
    );
  });

  // Without a backstop, an event that was never delivered leaves a record
  // wrong indefinitely — and the wrongness is invisible until somebody reads
  // it. Inventory rather than a HeadObject sweep because at ~$0.0025 per
  // million objects it is nearly free, where probing a 300k-object library
  // daily is 300k requests.
  it("configures a daily inventory as the backstop", async () => {
    await run(false);
    const inventories = byTypeSuffix("s3/inventory:Inventory");
    expect(inventories).toHaveLength(1);
    expect((inventories[0]!.inputs.schedule as { frequency: string }).frequency).toBe("Daily");
  });

  // Storage class alone would call an object in I-T's asynchronous archive
  // tier readable. It exists and cannot be read.
  it("asks for the access tier, not just the storage class", async () => {
    await run(false);
    const fields = byTypeSuffix("s3/inventory:Inventory")[0]!.inputs.optionalFields as string[];
    expect(fields).toContain("StorageClass");
    expect(fields).toContain("IntelligentTieringAccessTier");
  });

  // App-syncable files are not subject to archiving, so listing them would be
  // paying to enumerate rows nothing reads.
  it("inventories only common-data blobs", async () => {
    await run(false);
    const filter = byTypeSuffix("s3/inventory:Inventory")[0]!.inputs.filter as { prefix: string };
    expect(filter.prefix).toBe("common-data/");
  });

  // The report has to trigger its own ingestion, or it accumulates unread and
  // availability quietly has no backstop while appearing to have one.
  it("subscribes to the inventory manifest landing, keyed on the checksum file", async () => {
    await run(false);
    const fns = bucketNotification()[0]!.inputs.lambdaFunctions as Array<{
      events: string[];
      filterPrefix?: string;
      filterSuffix?: string;
    }>;
    const inventoryTrigger = fns.find((f) => f.filterPrefix?.includes("inventory"));
    expect(inventoryTrigger, "nothing ingests the inventory report").toBeTruthy();
    // S3 writes data files first and the checksum last, so keying on anything
    // else would ingest a partial report.
    expect(inventoryTrigger!.filterSuffix).toBe("manifest.checksum");
  });

  it("grants S3 permission to invoke the function, scoped to the bucket", async () => {
    await run(false);
    const perm = lambdaPermissions().find((p) => p.inputs.principal === "s3.amazonaws.com");
    expect(perm, "S3 cannot invoke the Lambda without an explicit permission").toBeTruthy();
    expect(perm!.inputs.action).toBe("lambda:InvokeFunction");
    // Scoped: any bucket in the account could otherwise invoke this function.
    expect(perm!.inputs.sourceArn).toBeTruthy();
  });
});

describe("ephemeral e2e installs (ephemeral=true) skip hardening", () => {
  it("leaves the DSQL cluster unprotected so teardown can drop it", async () => {
    await run(true);
    expect(dsqlCluster().inputs.deletionProtectionEnabled).toBe(false);
  });

  it("makes the files bucket self-emptying on destroy", async () => {
    await run(true);
    expect(filesBucket().inputs.forceDestroy).toBe(true);
  });

  it("makes the billing bucket self-emptying on destroy", async () => {
    // AWS's billing service writes a test object when the cost report is
    // created, so the uninstall's destroy finds the bucket non-empty.
    await run(true);
    expect(billingBucket().inputs.forceDestroy).toBe(true);
  });

  it("creates no versioning, SSE, or public-access-block resources", async () => {
    await run(true);
    expect(versioning()).toHaveLength(0);
    expect(sse()).toHaveLength(0);
    expect(pab()).toHaveLength(0);
  });

  // Object Lock requires versioning, and both would wedge repeated teardown —
  // hence it rides !ephemeral exactly like versioning does.
  it("leaves Object Lock off so the bucket can be torn down", async () => {
    await run(true);
    expect(filesBucket().inputs.objectLockEnabled).toBe(false);
    expect(objectLockConfig()).toHaveLength(0);
  });

  it("leaves ephemeral resources unprotected so the suite can tear them down", async () => {
    await run(true);
    expect(optionsByName.get("starkeep-files")?.protect).toBe(false);
    expect(optionsByName.get("starkeep-db")?.protect).toBe(false);
  });

  // A lifecycle rule on a disposable bucket would transition objects the
  // teardown then has to thaw before it can delete them.
  it("creates no lifecycle rule", async () => {
    await run(true);
    expect(lifecycle()).toHaveLength(0);
  });

  // The availability wiring is deliberately NOT skipped for ephemeral installs.
  // Neither a notification config nor an inventory config obstructs teardown
  // (both are deleted with the bucket), and skipping them meant the Tier-3
  // suite — the only test that performs a real install — never exercised the
  // IAM grants they need. That is precisely how an install reached a real
  // account missing s3:PutInventoryConfiguration.
  it("still creates the bucket notification, so the e2e install covers it", async () => {
    await run(true);
    expect(bucketNotification()).toHaveLength(1);
  });

  it("still creates the inventory, so the e2e install covers it", async () => {
    await run(true);
    expect(byTypeSuffix("s3/inventory:Inventory")).toHaveLength(1);
  });
});

describe("device sign-in wiring", () => {
  // The gateway's JWT authorizer keeps trusting the admin client alone, the
  // broker learns the device client's id, and a member's machine can reach
  // `/auth/config` with no credential. An undeclared gateway route answers 404
  // at the edge.
  it("puts the JWT authorizer on the cloud-apps client, and hands the broker the device client", async () => {
    await run(false);

    const authorizers = byTypeSuffix("apigatewayv2/authorizer:Authorizer");
    expect(authorizers.length).toBeGreaterThan(0);
    for (const authorizer of authorizers) {
      const jwt = authorizer.inputs.jwtConfiguration as { audiences?: string[] } | undefined;
      if (!jwt) continue;
      expect(jwt.audiences).toEqual(["client123"]);
    }

    const functions = byTypeSuffix("lambda/function:Function");
    const withDeviceClient = functions.filter((f) => {
      const env = (f.inputs.environment as { variables?: Record<string, string> } | undefined)
        ?.variables;
      return env?.STARKEEP_DEVICE_USER_POOL_CLIENT_ID === "deviceclient456";
    });
    // The broker, and the job dispatcher, which shares its environment.
    expect(withDeviceClient.map((f) => f.name).sort()).toEqual(["api", "dispatcher"]);
  });

  it("verifies cloud app tokens against the cloud-apps client, never the admin client", async () => {
    await run(false);
    const functions = byTypeSuffix("lambda/function:Function");
    const clientIds = functions
      .map(
        (f) =>
          (f.inputs.environment as { variables?: Record<string, string> } | undefined)?.variables
            ?.STARKEEP_USER_POOL_CLIENT_ID,
      )
      .filter((id): id is string => id !== undefined);
    // The broker, the job dispatcher and the session authorizer.
    expect(clientIds).toEqual(["client123", "client123", "client123"]);
  });

  it("hands the broker the mobile-apps client and the sign-in page's domain", async () => {
    await run(false);
    const broker = byTypeSuffix("lambda/function:Function").find(
      (f) =>
        (f.inputs.environment as { variables?: Record<string, string> } | undefined)?.variables
          ?.STARKEEP_DEVICE_USER_POOL_CLIENT_ID,
    );
    const env = (broker!.inputs.environment as { variables: Record<string, string> }).variables;
    expect(env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID).toBe("mobileclient789");
    expect(env.STARKEEP_COGNITO_DOMAIN).toBe("teststack-123.auth.us-east-1.amazoncognito.com");
    // Where the broker finds out that the consent pages answer on the domain.
    expect(env.CONNECT_ADDRESS_PARAM).toBe("/starkeep/app-creds/_connect-address");
    // A cloud without its own domain looks for no other address of the sign-in page.
    expect(env).not.toHaveProperty("SIGN_IN_ADDRESS_PARAM");
  });

  it("declares the sign-in pages and the key registration on the gateway with no authorizer", async () => {
    await run(false);
    const keys = byTypeSuffix("apigatewayv2/route:Route").map((r) => r.inputs.routeKey);
    for (const routeKey of [
      "GET /auth/start",
      "GET /auth/callback",
      "GET /auth/complete",
      "GET /auth/sign-out",
      "GET /auth/signed-out",
      "POST /apps/{appId}/mobile/keys",
    ]) {
      const routes = byTypeSuffix("apigatewayv2/route:Route").filter(
        (r) => r.inputs.routeKey === routeKey,
      );
      expect(routes, `${routeKey} among ${keys.join(", ")}`).toHaveLength(1);
      expect(routes[0]!.inputs.authorizerId).toBeUndefined();
    }
  });

  // The stack knows a deployed route by its name, so a new name replaces the route.
  it("declares each consent route on the gateway under its name, with no authorizer", async () => {
    await run(false);
    const routes = byTypeSuffix("apigatewayv2/route:Route").filter((r) =>
      /^(GET|POST) \/connect/.test(String(r.inputs.routeKey)),
    );
    expect(Object.fromEntries(routes.map((r) => [r.name, r.inputs.routeKey]))).toEqual({
      "route-connect": "GET /connect",
      "route-connect-approve": "POST /connect/approve",
      "route-connect-callback": "GET /connect/callback",
      "route-connect-jwks": "GET /connect/jwks.json",
      "route-connect-job": "GET /connect/job",
      "route-connect-job-approve": "POST /connect/job/approve",
      "route-connect-authorize": "GET /connect/authorize",
      "route-connect-authorize-approve": "POST /connect/authorize/approve",
      "route-connect-token": "POST /connect/token",
      "route-connections": "GET /connections",
      "route-connections-revoke": "POST /connections/{id}/revoke",
      "route-connections-job-schedule": "POST /connections/jobs/{id}/schedule",
      "route-connections-job-revoke": "POST /connections/jobs/{id}/revoke",
    });
    for (const route of routes) expect(route.inputs.authorizerId, route.name).toBeUndefined();
  });

  // AWS refuses a setting for a route that does not exist yet.
  it("makes each route with a limit of its own before the stage that names it", async () => {
    await run(false);
    const [stage] = byTypeSuffix("apigatewayv2/stage:Stage");
    const limited = (stage!.inputs.routeSettings as { routeKey: string }[]).map((r) => r.routeKey);
    const first = optionsByName.get(stage!.name)!.dependsOn as aws.apigatewayv2.Route[];
    const keys = await Promise.all(
      first.map((route) => new Promise((resolve) => route.routeKey.apply(resolve))),
    );
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.filter((routeKey) => !keys.includes(routeKey))).toEqual([]);
  });

  it("routes a computer's question about its account on Drive's channel alone (STA-634)", async () => {
    await run(false);
    const routes = byTypeSuffix("apigatewayv2/route:Route").filter((r) =>
      String(r.inputs.routeKey).endsWith("/account"),
    );
    // With {appId} in the key, the route would take each app's own page at /account.
    expect(routes.map((r) => r.inputs.routeKey)).toEqual(["GET /apps/starkeep-drive/account"]);
    // The handler checks the token, as for the deployment's settings.
    expect(routes[0]!.inputs.authorizerId).toBeUndefined();
  });

  it("declares GET /auth/config on the gateway with no authorizer", async () => {
    await run(false);

    const routes = byTypeSuffix("apigatewayv2/route:Route").filter(
      (r) => r.inputs.routeKey === "GET /auth/config",
    );
    expect(routes).toHaveLength(1);
    expect(routes[0]!.inputs.authorizationType ?? "NONE").toBe("NONE");
    expect(routes[0]!.inputs.authorizerId).toBeUndefined();
  });
});

describe("scheduled jobs", () => {
  const fnNamed = (name: string) =>
    byTypeSuffix("lambda/function:Function").find((r) => r.inputs.name === name)!;

  it("runs the dispatcher on the broker's role and bundle, with room for a full run", async () => {
    await buildProgram(false);
    const api = fnNamed("starkeep-app-cloud-data-server-api");
    const dispatcher = fnNamed("starkeep-app-cloud-data-server-dispatcher");
    expect(dispatcher.inputs).toMatchObject({
      handler: "dispatcher.handler",
      role: api.inputs.role,
      timeout: 900,
      runtime: "nodejs24.x",
    });
    // Same database, keys and pools as the broker.
    const env = (r: CreatedResource) =>
      (r.inputs.environment as { variables: Record<string, unknown> }).variables;
    const { STARKEEP_DISPATCHER_FUNCTION, ...brokerEnv } = env(api);
    expect(STARKEEP_DISPATCHER_FUNCTION).toBe("starkeep-app-cloud-data-server-dispatcher");
    expect(env(dispatcher)).toEqual(brokerEnv);
  });

  it("never retries a dispatcher event", async () => {
    await buildProgram(false);
    const configs = byTypeSuffix("functionEventInvokeConfig:FunctionEventInvokeConfig");
    expect(configs).toHaveLength(1);
    expect(configs[0]!.inputs).toMatchObject({
      functionName: "starkeep-app-cloud-data-server-dispatcher",
      maximumRetryAttempts: 0,
    });
  });

  it("wakes the dispatcher every five minutes from one rule it alone may invoke from", async () => {
    await buildProgram(false);
    const rules = byTypeSuffix("cloudwatch/eventRule:EventRule");
    expect(rules).toHaveLength(1);
    expect(rules[0]!.inputs).toMatchObject({
      name: "starkeep-jobs-tick",
      scheduleExpression: "rate(5 minutes)",
    });
    const targets = byTypeSuffix("cloudwatch/eventTarget:EventTarget");
    expect(targets.map((t) => t.inputs.arn)).toEqual(["arn:fake:dispatcher"]);
    const permission = lambdaPermissions().find(
      (p) => p.inputs.principal === "events.amazonaws.com",
    )!;
    expect(permission.inputs).toMatchObject({
      function: "starkeep-app-cloud-data-server-dispatcher",
      sourceArn: "arn:fake:jobs-tick",
    });
  });

  it("routes the platform's job path, the job routes, the job consent pages, the vault and browser-key registration to the broker", async () => {
    await buildProgram(false);
    const keys = byTypeSuffix("apigatewayv2/route:Route").map((r) => r.inputs.routeKey);
    for (const key of [
      "ANY /apps/{appId}/_starkeep/{proxy+}",
      "GET /apps/{appId}/jobs",
      "POST /apps/{appId}/jobs/{name}/run",
      "GET /connect/job",
      "POST /connect/job/approve",
      "POST /connections/jobs/{id}/schedule",
      "POST /connections/jobs/{id}/revoke",
      "ANY /apps/{appId}/vault",
      "ANY /apps/{appId}/vault/{proxy+}",
      "POST /apps/{appId}/browser/keys",
    ]) {
      expect(keys).toContain(key);
    }
    const stage = byTypeSuffix("apigatewayv2/stage:Stage")[0]!;
    const throttled = (stage.inputs.routeSettings as { routeKey: string }[]).map((r) => r.routeKey);
    expect(throttled).toContain("POST /connect/job/approve");
  });
});

describe("the cost report switch (STA-148)", () => {
  const billingBuckets = () =>
    byTypeSuffix("s3/bucketV2:BucketV2").filter((r) => r.name === "starkeep-billing");
  const billingPolicies = () =>
    byTypeSuffix("s3/bucketPolicy:BucketPolicy").filter(
      (r) => r.name === "starkeep-billing-policy",
    );
  const reports = () => byTypeSuffix("cur/reportDefinition:ReportDefinition");

  it("declares the report, the billing bucket and its policy with today's inputs when the report is on", async () => {
    const outputs = await run(false, { costReport: true });
    expect(billingBuckets()).toHaveLength(1);
    expect(billingBuckets()[0]!.inputs).toMatchObject({
      bucket: "starkeep-billing-111122223333-us-east-2",
      forceDestroy: false,
    });
    expect(billingPolicies()).toHaveLength(1);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]!.inputs).toMatchObject({
      reportName: "starkeep-billing",
      timeUnit: "DAILY",
      format: "textORcsv",
      compression: "GZIP",
      s3Bucket: "starkeep-billing-111122223333-us-east-2",
      s3Prefix: "reports",
      s3Region: "us-east-2",
      refreshClosedReports: true,
      reportVersioning: "OVERWRITE_REPORT",
    });
    expect(outputs.billingBucketName).toBeDefined();
  });

  it("keeps the billing bucket and its policy, and drops the report, when the report is off and the bucket is kept", async () => {
    const outputs = await run(false, { costReport: false, keepBillingBucket: true });
    expect(reports()).toHaveLength(0);
    expect(billingBuckets()).toHaveLength(1);
    expect(billingBuckets()[0]!.inputs).toMatchObject({
      bucket: "starkeep-billing-111122223333-us-east-2",
      forceDestroy: false,
    });
    expect(billingPolicies()).toHaveLength(1);
    expect(outputs.billingBucketName).toBeDefined();
  });

  it("declares no report, no billing bucket and no bucket policy when the report is off and no bucket is kept", async () => {
    const outputs = await run(false, { costReport: false });
    expect(reports()).toHaveLength(0);
    expect(billingBuckets()).toHaveLength(0);
    expect(billingPolicies()).toHaveLength(0);
    expect(outputs.billingBucketName).toBeUndefined();
  });

  it("ignores keepBillingBucket when the report is on", async () => {
    await run(false, { costReport: true, keepBillingBucket: false });
    expect(billingBuckets()).toHaveLength(1);
    expect(reports()).toHaveLength(1);
  });
});

describe("another build of the cloud data server", () => {
  it("deploys only to a disposable test cloud, and is refused before any AWS call otherwise", async () => {
    const renewAdmin = vi.fn();
    for (const ephemeral of [undefined, false]) {
      const config = {
        stackPrefix: "sktestunit",
        region: "us-west-2",
        accountId: "123456789012",
        managerRoleArn: "arn:aws:iam::123456789012:role/manager",
        renewAdmin,
        bundlePath: "/tmp/emulator-build.zip",
        ...(ephemeral === undefined ? {} : { ephemeral }),
      } as unknown as CloudDataServerInstallConfig;
      await expect(installCloudDataServer(config)).rejects.toThrow(
        "Another build of the cloud data server deploys only to a disposable test cloud (ephemeral).",
      );
    }
    expect(renewAdmin).not.toHaveBeenCalled();
  });
});
