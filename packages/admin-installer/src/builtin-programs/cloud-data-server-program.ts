/**
 * Inline Pulumi program for the cloud-data-server built-in app.
 *
 * Provisions the cloud-side data plane:
 *   - Aurora DSQL cluster (the per-user metadata index)
 *   - S3 files bucket + bucket policy (apps/<id>/* prefix isolation)
 *   - Lambda function (the protocol-core broker) using the per-app role
 *     ${stackPrefix}-app-cloud-data-server-role minted by Manager outside Pulumi
 *   - CloudWatch log group for the Lambda
 *   - The job dispatcher (a second function on the same role and bundle) and
 *     the EventBridge rule that wakes it every five minutes
 *   - API Gateway v2 + Cognito JWT authorizer + explicit reserved sub-namespaces
 *   - With the bootstrap's `push` capability (STA-353): the notice
 *     authorizer's function, the IoT custom authorizer `<prefix>-push` and
 *     the broker's notice environment
 *
 * Stack outputs match the previous SST shape so per-app Pulumi installs can
 * read apiGatewayId and authorizerId to attach their own routes:
 *   auroraHostname, bucketName, apiGatewayUrl, publicBaseUrl, apiGatewayId,
 *   authorizerId, sessionAuthorizerId, originAuthorizerId,
 *   delegatedAuthorizerId, region
 *
 * The Lambda's IAM role is NOT a Pulumi resource — Manager mints it as part
 * of the install pipeline (createAppRole + broker-power policy). Pulumi only
 * references its ARN.
 */

import { createHmac } from "node:crypto";
import * as aws from "@pulumi/aws";
import { appAssetsBucketName } from "../static-assets";
import { OLD_COMMON_DATA_KEY_PREFIX } from "../temp-policies";
import {
  FETCH_CONTEXT_HEADER,
  HOST_MODE_HEADER,
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  mainAddressOnlyFunctionCode,
  commonDataFilePathFunctionCode,
  sitePathsFunctionCode,
} from "./edge-functions";
import { SITE_HEADERS_FUNCTION_CODE } from "./site-headers-function";
import { COMMON_DATA_HEADERS_FUNCTION_CODE } from "./common-data-headers-function";
import { buildAddressMap, nowInSeconds } from "../edge-address-map";
import type { OwnAddressRow } from "../registry";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import {
  ARCHIVE_SIZE_FLOOR_BYTES,
  DEPLOYMENT_SETTINGS_ROUTE,
  AUTH_CONFIG_ROUTE,
  AUTH_START_ROUTE,
  AUTH_CALLBACK_ROUTE,
  AUTH_COMPLETE_ROUTE,
  AUTH_SIGN_OUT_ROUTE,
  AUTH_SIGNED_OUT_ROUTE,
  MOBILE_KEYS_ROUTE,
  BROWSER_KEYS_ROUTE,
  CONNECT_AUTHORIZE_APPROVE_ROUTE,
  CONSENT_ROUTES,
  CONNECT_AUTHORIZE_ROUTE,
  CONNECT_TOKEN_ROUTE,
  OAUTH_AS_METADATA_ROUTE,
  OAUTH_PRM_PREFIX,
  CONNECT_JOB_APPROVE_ROUTE,
  ORIGIN_HEADER,
  INTENT_TAG_KEY,
  LADDER_TAG_KEY,
  LADDER_TAG_COMPLETE,
  COMMON_DATA_KEY_PREFIX,
  TICKET_KEY_LABEL,
  PUSH_TICKET_ROUTE,
  DEVICE_ACCOUNT_ROUTE,
  DRIVE_CHANNEL_ID,
  connectAddressParameterName,
  signInAddressParameterName,
} from "@starkeep/protocol-primitives";

// ---------------------------------------------------------------------------
// Cost / DoS guardrails
//
// The data plane is fully pay-per-use (Lambda + DSQL + S3), so volumetric
// abuse of the internet-reachable gateway turns directly into the customer's
// AWS bill rather than a clean outage. These two limits bound the blast radius
// at zero fixed monthly cost:
//
//   - Gateway throttle caps the *request rate* reaching the Lambda. The default
//     APIGW account ceiling is ~10k rps; we clamp the shared stage far below
//     that. Tune up if a real deployment legitimately needs more.
//   - Reserved concurrency is the hard *dollar ceiling*: even if throttling were
//     mis-tuned, the Lambda can never run more than this many copies at once, so
//     parallel DSQL connections and S3 ops — and thus spend-per-second — are
//     bounded regardless. Legitimate bursts past the cap get 429'd, so size it
//     to real peak load. NOTE: currently disabled — a default AWS account's
//     total Lambda concurrency limit (10) makes any reservation impossible; see
//     the reservedConcurrentExecutions site below.
//
// Single named home so an operator can retune without hunting through the body.
// ---------------------------------------------------------------------------
export const GATEWAY_THROTTLE_RATE_LIMIT = 50; // steady-state req/s across the whole shared stage
export const GATEWAY_THROTTLE_BURST_LIMIT = 100; // token-bucket burst allowance
// The anonymous OAuth endpoints get a tighter limit of their own. A client
// reads the protected resource metadata once per connection, so the limit
// costs it nothing, and each read queries DSQL.
const OAUTH_THROTTLE_RATE_LIMIT = 5;
const OAUTH_THROTTLE_BURST_LIMIT = 10;
const OAUTH_PRM_ROUTE_KEY = `GET ${OAUTH_PRM_PREFIX}/apps/{appId}/{path+}`;
const OAUTH_THROTTLED_ROUTE_KEYS = [
  OAUTH_PRM_ROUTE_KEY,
  `GET ${CONNECT_AUTHORIZE_ROUTE}`,
  `POST ${CONNECT_AUTHORIZE_APPROVE_ROUTE}`,
  `POST ${CONNECT_TOKEN_ROUTE}`,
  `POST ${CONNECT_JOB_APPROVE_ROUTE}`,
];
// What a public link opens gets a limit of its own too. The gateway counts each
// route alone, so one route takes every address of a link. The edge answers
// repeated requests for one address, and only the first one a minute counts
// here. Each 60 photos of an album have an address of their own. CloudFront
// passes HEAD on, which a GET route refuses, and ANY counts both together.
const PUBLIC_SHARE_THROTTLE_RATE_LIMIT = 5;
const PUBLIC_SHARE_THROTTLE_BURST_LIMIT = 10;
const PUBLIC_SHARE_ROUTE_KEY = "ANY /public-shares/{path+}";
// The pages of the links count apart from what the pages load.
/** MUST match LINK_PAGES_PREFIX in the cloud-data-server's public-link-page.ts. */
const LINK_PAGES_PREFIX = "/public-link-pages";
const LINK_PAGE_ROUTE_KEY = `ANY ${LINK_PAGES_PREFIX}/{path+}`;
/**
 * The address of a public link's page: `/apps/<appId>/p/` and the 22 characters
 * of a link token (`LINK_TOKEN_PATTERN` in the cloud-data-server). The exact
 * length keeps the app's other addresses with `/p/` in the default behavior.
 */
const LINK_PAGE_PATH_PATTERN = `/apps/*/p/${"?".repeat(22)}`;

/**
 * How long a landed object's S3 event may wait in Lambda's async queue before
 * Lambda drops it: the minimum Lambda accepts (decision "A landed object's
 * event waits at most a minute, with no retry").
 */
export const LANDED_OBJECT_EVENT_MAX_AGE_SECONDS = 60;

/**
 * How often the job dispatcher wakes. Due times live in DSQL, so the rule
 * never changes when a user enrolls or re-times a job.
 */
export const JOBS_TICK_SCHEDULE = "rate(5 minutes)";
// TEMPORARILY DISABLED (see usage site below): unusable on a default AWS account
// whose total Lambda concurrency limit is 10 — any reservation drops unreserved
// below its floor of 10 and 400s the install. Re-enable with the account quota fix.
// const LAMBDA_RESERVED_CONCURRENCY = 20; // max concurrent broker invocations

export interface CloudDataServerProgramContext {
  stackPrefix: string;
  region: string;
  accountId: string;
  /** ARN of the per-app role minted by Manager (used as the Lambda execution role). */
  appRoleArn: string;
  /** Local filesystem path to the prebuilt Lambda zip (admin-installer reads it from disk). */
  distZipPath: string;
  /**
   * Base64-encoded SHA-256 of dist.zip. Wired to aws.lambda.Function.sourceCodeHash
   * so Pulumi detects bundle changes across redeploys. Mirrors the per-app installer.
   */
  bundleHash: string;
  /** Cognito user-pool resources from bootstrap, needed to wire the JWT authorizer. */
  userPoolId: string;
  /**
   * The client cloud app sessions sign in with, on the managed login page.
   * The broker's HMAC branch, the session authorizer and the JWT authorizer
   * accept only its tokens, so an admin-client token reaches the identity
   * pool and nothing on the data plane.
   */
  cloudAppsUserPoolClientId: string;
  /**
   * The client mobile apps sign in with. The broker accepts its tokens only
   * with a signature by an attested key, on the mobile branch.
   */
  mobileAppsUserPoolClientId: string;
  /**
   * The client the consent and connections pages sign in with. The broker
   * stores one of its refresh tokens per delegation and mints ID tokens from
   * it to check the user's groups. No data branch accepts its tokens.
   */
  connectorsUserPoolClientId: string;
  /**
   * The client desktops sign in with. The broker accepts its tokens with no
   * app signature, on the device-token branch, and serves its id from
   * `GET /auth/config`.
   */
  deviceUserPoolClientId: string;
  /** Host name of the managed login page, which `/auth/*` redirects to. */
  cognitoDomain: string;
  /**
   * When true, this install provisions *disposable* infrastructure (the cloud
   * e2e suite) and the production data-protection hardening is skipped:
   *   - DSQL deletion protection stays OFF so teardown can drop the cluster.
   *   - The files bucket gets NO versioning (versioned/delete-markered objects
   *     would block bucket deletion on repeated e2e teardown), no explicit
   *     SSE-S3 assertion, and no public-access block.
   *
   * Defaults to false everywhere except the e2e harness, so real user accounts
   * are hardened by default. AWS still applies its own defaults to ephemeral
   * resources (SSE-S3 on new buckets, account-level block-public-access,
   * DSQL encryption + PITR); this flag only governs the *explicit* hardening
   * we assert on top of those defaults.
   */
  ephemeral: boolean;
  /**
   * Whether the deployment sends change notices (STA-353). True only when
   * the bootstrap names the `push` capability, because the notice
   * authorizer's create needs the boundary's IoT grants. When false, the
   * program builds no push resource and the broker offers no notices.
   */
  push?: boolean;
  /**
   * Days an `archive`-intent original waits, after its ladder is confirmed
   * complete, before transitioning to Deep Archive.
   *
   * A primary setting, not a safety margin. Under Intelligent-Tiering the whole
   * range from a week to a year spans well under a dollar a month at the
   * operator's scale and flattens after 90 days, so the number is chosen for
   * how long you want to be able to change your mind — about a derivation bug,
   * or about an original you are still editing — rather than for cost.
   */
  archiveHoldDays?: number;
  /**
   * The custom domain the distribution answers on, besides its own
   * `cloudfront.net` name, or undefined for none. In "route53" mode the domain's
   * zone sits in this account and the program owns the certificate and every
   * record. In "external" mode the installer holds an issued certificate outside
   * the stack and the operator keeps the DNS records. See custom-domain.ts.
   */
  customDomain?: CloudDataServerCustomDomain;
  /**
   * The installed web apps' addresses and last moves, which the installer
   * reads from the registry before Pulumi runs. The program builds the
   * edge's address map from them for the domain it attaches
   * (`edge-address-map.ts`). Absent, as on a first install, no app has an
   * entry.
   */
  ownAddressRows?: readonly OwnAddressRow[];
  /**
   * Whether the deployment keeps the legacy cost and usage report (STA-148).
   * On, the program declares the report definition, the billing bucket and
   * its policy, with the inputs every earlier version used. The install
   * resolves the value from the operator's request or from the stack's state
   * (see `resolveCostReport` in builtin-installs.ts).
   */
  costReport: boolean;
  /**
   * With the report off, keep declaring the billing bucket and its policy,
   * unchanged, so Pulumi deletes only the report and leaves the bucket and
   * the report files already written. The install sets it when the stack
   * holds a bucket with at least one object; a bucket left empty by a refused
   * report creation goes. Ignored while the report is on.
   */
  keepBillingBucket?: boolean;
}

export type CloudDataServerCustomDomain = (
  | {
      name: string;
      mode: "route53";
      hostedZoneId: string;
      /**
       * False when `*.<name>` already holds a record the stack did not create
       * on a domain that went live before own addresses (CLOUD-SETUP-177): the
       * distribution then claims no wildcard alias, the stack writes no
       * wildcard record, and every app stays on the shared address.
       */
      wildcard?: boolean;
    }
  | {
      name: string;
      mode: "external";
      certificateArn: string;
      /**
       * False while public DNS does not yet send the domain to the
       * distribution: the alias and certificate attach, but the public base
       * URL and the signing domain keep the cloudfront.net name.
       */
      canonical: boolean;
      /**
       * Whether the certificate also names `*.<name>`, which the wildcard
       * alias and apps' own addresses need (STA-95). A certificate issued
       * before own addresses names the domain alone.
       */
      wildcard: boolean;
    }
) & {
  /**
   * True for a certificate the distribution keeps after a removal: no alias, no
   * A record, never canonical. The certificate stays on the distribution, and
   * in route53 mode so do its validation record and the stack's certificate,
   * so ACM keeps renewing it. A later domain swaps it out, or the uninstall
   * deletes the distribution, and ACM releases it at once after either. See
   * KeptCertificate in custom-domain.ts.
   */
  detached?: boolean;
};

/**
 * Below this, archiving costs more than not archiving.
 *
 * Deep Archive bills a 40 KB per-object overhead and a 180-day minimum
 * duration, so a small object is both more expensive and slower to read once
 * frozen. Strictly worse on both axes, which is why this is a floor rather than
 * a tuning knob. The stand-in standards' size floor, so the platform never
 * tags an object this rule then ignores.
 */
const ARCHIVE_MIN_OBJECT_BYTES = ARCHIVE_SIZE_FLOOR_BYTES;

const DEFAULT_ARCHIVE_HOLD_DAYS = 7;

/** How long a file that `starkeep update --cleanup` deleted can be recovered. */
const OLD_LAYOUT_RECOVERY_DAYS = 30;

/**
 * Where inventory reports land.
 *
 * A reserved prefix inside the files bucket, deliberately outside `common-data/` so
 * the reports are not themselves inventoried, are not served by CloudFront, and
 * cannot be mistaken for record blobs by anything walking the shared namespace.
 */
const INVENTORY_PREFIX = "_starkeep/inventory/";

export function buildCloudDataServerProgram(
  ctx: CloudDataServerProgramContext,
): () => Promise<Record<string, unknown>> {
  return async () => {
    // CloudFront URL-signing config (Part B) is stored as a single SSM
    // SecureString JSON blob { keyPairId, domain, privateKey }, read by the
    // Lambda at runtime. The Lambda's env carries only this (static, no
    // resource dependency) parameter NAME, so the Lambda needs no ordering
    // relationship with the CloudFront resources. Stored under the existing
    // `/${stackPrefix}/app-creds/` prefix — the only SSM path the CDS Lambda
    // role can read.
    //
    // The parameter is NOT created here: the CDS Pulumi stack runs as the CDS
    // role, which is deliberately read-only on SSM (it verifies HMAC secrets;
    // it never writes app-creds — Manager does). Instead this program exports
    // the signing material (keyPairId, domain, privateKey) as stack outputs and
    // the installer writes the SecureString post-Pulumi under Manager creds —
    // mirroring how the Pulumi passphrase and per-app HMAC secrets are minted.
    // See putCloudFrontSigningParameter in app-creds.ts. The name is shared via
    // this exported constant so both sides agree; keep them in lockstep.
    const cloudfrontSigningParamName = `/${ctx.stackPrefix}/app-creds/_cloudfront-signing`;
    // The delegation signing key, written the same way: this program makes
    // the key and exports it, and the installer writes the SecureString under
    // Manager creds. See putDelegationSigningParameter in app-creds.ts.
    const delegationSigningParamName = `/${ctx.stackPrefix}/app-creds/_delegation-signing`;

    // -----------------------------------------------------------------------
    // Delegation signing key and the CloudFront origin secret
    // -----------------------------------------------------------------------
    //
    // ECDSA P-256 for ES256 delegation tokens. Generated through the TLS
    // provider so the key stays stable in Pulumi state across updates: a new
    // key on every `pulumi up` would invalidate every token users handed to
    // outside clients.
    const delegationKey = new tls.PrivateKey(`${ctx.stackPrefix}-delegation-signing-key`, {
      algorithm: "ECDSA",
      ecdsaCurve: "P256",
    });
    // The value CloudFront adds to every request it forwards to the gateway,
    // derived from the key so the deployment holds one secret rather than two.
    // It separates the shared origin from the execute-api hostname; see
    // origin-header.ts in the cloud-data-server.
    const originSecret = pulumi.secret(
      delegationKey.privateKeyPem.apply((pem) =>
        createHmac("sha256", pem).update("starkeep-cloudfront-origin-header").digest("base64url"),
      ),
    );

    // -----------------------------------------------------------------------
    // DSQL cluster
    // -----------------------------------------------------------------------
    const cluster = new aws.dsql.Cluster(
      `${ctx.stackPrefix}-db`,
      {
        // Protect real user clusters from accidental destroy; ephemeral e2e
        // clusters stay unprotected so the suite can tear them down each run.
        deletionProtectionEnabled: !ctx.ephemeral,
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
          // Every other resource in this stack carries its stack prefix in its
          // own name, so teardown can select by name. A DSQL cluster's identifier
          // is assigned by AWS, so this tag is the only thing that says which
          // deployment the cluster belongs to — and without it teardown for one
          // prefix cannot tell its own cluster from another deployment's.
          "starkeep:stackPrefix": ctx.stackPrefix,
        },
      },
      {
        /**
         * The same guard as the files bucket, and it is *not* redundant with
         * `deletionProtectionEnabled` above.
         *
         * That flag is enforced by AWS at the moment of deletion. This one is
         * enforced by Pulumi at the moment of *planning*, so a plan that would
         * replace this cluster fails before it touches anything — rather than
         * getting partway, as the bucket's replacement did, and leaving the
         * stack in a state where some resources are gone and some are not.
         *
         * Two layers because they fail at different times, and the earlier
         * failure is the more useful one.
         */
        protect: !ctx.ephemeral,
      },
    );

    const auroraHostname = pulumi.interpolate`${cluster.identifier}.dsql.${ctx.region}.on.aws`;

    // -----------------------------------------------------------------------
    // Files bucket + bucket policy
    // -----------------------------------------------------------------------
    const bucket = new aws.s3.BucketV2(
      `${ctx.stackPrefix}-files`,
      {
        bucket: `${ctx.stackPrefix}-files-${ctx.accountId}-${ctx.region}`,
        // Ephemeral e2e buckets self-empty on `pulumi destroy` so repeated
        // teardown isn't wedged by leftover objects; real user buckets keep the
        // default guard (destroy fails on a non-empty bucket) so a stray destroy
        // can't silently wipe customer files. forceDestroy is only ever true when
        // versioning is off (both ride ctx.ephemeral), so the existing
        // s3:DeleteObject grant suffices — no s3:DeleteObjectVersion is needed.
        forceDestroy: ctx.ephemeral,
        // Object Lock — the flag ONLY, never a bucket-level default retention.
        //
        // This can only be set at bucket creation. A bucket that misses it can
        // never get Object Lock without an AWS Support request, so it has to
        // land before anyone has a bucket worth protecting, ahead of the
        // retention that uses it.
        //
        // Setting the flag makes nothing undeletable. A bucket with Object Lock
        // enabled and no retention configured behaves exactly like an ordinary
        // bucket; objects become undeletable only when a retain-until date is
        // written on them individually. There must NEVER be a bucket-level
        // default retention here — compliance retention can be extended but not
        // reduced, so anything written under a bucket default would be
        // permanently undeletable, which would make rendition supersession
        // impossible. Retention is set per object, on `archive` intent only.
        //
        // Rides !ctx.ephemeral exactly like versioning does (Object Lock
        // requires versioning, and AWS turns it on implicitly at creation), or
        // an e2e bucket could never be torn down.
        objectLockEnabled: !ctx.ephemeral,
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      },
      {
        /**
         * Refuse to delete this bucket, including as half of a replacement.
         *
         * ## What this prevents
         *
         * `objectLockEnabled` is **ForceNew** in the AWS provider, because AWS can
         * only set Object Lock at bucket creation. So on a stack whose bucket
         * predates that field, the provider does not report an error — it reports
         * "this requires replacement", and Pulumi plans a delete and a create.
         * S3 bucket names are globally unique, so the delete has to go *first*:
         * the policy, versioning, public-access block, CORS and encryption
         * configuration are all torn down, then the bucket itself.
         *
         * Without `protect`, only S3's refusal to delete a bucket that holds
         * objects (`BucketNotEmpty`) stands between that plan and the user's
         * files. `protect` turns the plan into an error.
         *
         * ## Why this does not block teardown
         *
         * `scripts/teardown-cloud-data-server.sh` deletes through the AWS CLI and
         * empties the bucket first; it never runs `pulumi destroy`. A deliberate
         * teardown is unaffected. What is blocked is an *incidental* delete —
         * one nobody asked for, arriving as a side effect of deploying a Lambda.
         *
         * Off for ephemeral e2e stacks, which are created and destroyed by the
         * suite and hold nothing.
         */
        protect: !ctx.ephemeral,
      },
    );

    // Data-protection hardening — asserted explicitly for real user accounts;
    // skipped for ephemeral e2e buckets (see ctx.ephemeral). The IAM
    // foundational permissions boundary already grants the three Put* actions
    // these resources require (PutBucketVersioning / PutEncryptionConfiguration
    // / PutBucketPublicAccessBlock), so this is purely additive.
    if (!ctx.ephemeral) {
      // Versioning: keep prior object versions so an overwrite or delete of a
      // user file is recoverable. Deliberately off for e2e — versioned objects
      // and delete markers block bucket deletion on repeated teardown.
      new aws.s3.BucketVersioningV2(`${ctx.stackPrefix}-files-versioning`, {
        bucket: bucket.id,
        versioningConfiguration: { status: "Enabled" },
      });

      // Encryption at rest: assert SSE-S3 (AES256) rather than relying on the
      // implicit AWS bucket default, so the posture is visible in IaC and
      // survives any future change to AWS defaults. A customer-managed KMS key
      // is intentionally NOT used here: the permissions boundary only grants
      // kms:Decrypt via SSM, so a CMK would require widening IAM and granting
      // the broker role KMS access — a separate, larger change.
      new aws.s3.BucketServerSideEncryptionConfigurationV2(`${ctx.stackPrefix}-files-sse`, {
        bucket: bucket.id,
        rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }],
      });

      // Block all public access. Presigned-URL access (SigV4) and the Deny-only
      // cross-app bucket policy below are unaffected; this only forecloses
      // public ACLs/policies ever being added.
      new aws.s3.BucketPublicAccessBlock(`${ctx.stackPrefix}-files-pab`, {
        bucket: bucket.id,
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
      });
    }

    // -----------------------------------------------------------------------
    // Archive lifecycle — ONE rule, tag-filtered
    // -----------------------------------------------------------------------
    //
    // The conjunction is the whole safety argument. An object transitions to
    // Deep Archive only when it carries BOTH tags: `starkeep:intent=archive`
    // (its writer declared it can tolerate a 48-hour read) AND
    // `starkeep:ladder=complete` (something cheaper is confirmed readable in
    // its place). Either alone is not enough — an original whose derived ladder
    // is incomplete is still the only readable form of that record, and
    // freezing it would put the sole copy behind a thaw.
    //
    // Renditions need no rule at all. They are never tagged, so they are
    // structurally ineligible: an untagged object cannot match this filter,
    // which is a stronger guarantee than a rule that reads a value correctly.
    //
    // The ~1 MB floor is not a tuning knob. Deep Archive bills a 40 KB
    // per-object overhead plus a minimum 180-day duration, so below roughly a
    // megabyte an archived object costs *more* than leaving it in
    // Intelligent-Tiering — and it is slower to read. Archiving it would be
    // strictly worse on both axes.
    //
    // `archiveHoldDays` is expressed here as the transition's `days`. It is a
    // primary user-facing setting rather than a safety margin: it buys a week
    // to catch a derivation bug before the input is behind a 48-hour thaw, and
    // it is what someone who edits recent originals will ask to change.
    //
    // Paused: the rule is installed `Disabled` until the
    // platform stabilizes, so no original moves to Deep Archive while the data
    // layout is still changing. Routes keep writing both tags. S3 counts `days`
    // from object creation, so re-enabling moves every tagged object older than
    // the threshold on the next evaluation.
    if (!ctx.ephemeral) {
      new aws.s3.BucketLifecycleConfigurationV2(`${ctx.stackPrefix}-files-lifecycle`, {
        bucket: bucket.id,
        rules: [
          {
            id: "starkeep-archive-complete-originals",
            status: "Disabled",
            filter: {
              and: {
                tags: {
                  [INTENT_TAG_KEY]: "archive",
                  [LADDER_TAG_KEY]: LADDER_TAG_COMPLETE,
                },
                objectSizeGreaterThan: ARCHIVE_MIN_OBJECT_BYTES,
              },
            },
            transitions: [
              {
                days: ctx.archiveHoldDays ?? DEFAULT_ARCHIVE_HOLD_DAYS,
                storageClass: "DEEP_ARCHIVE",
              },
            ],
          },
          // A device keeps a large upload's id and finished parts between
          // attempts, and S3 bills those parts until the upload completes or is
          // aborted. A device that never comes back would leave them forever,
          // and no list call can find them: listing in-progress uploads needs a
          // permission no app role holds. Seven days outlasts any resumption
          // worth having; a device holding an id older than that gets
          // NoSuchUpload on its next part and starts over.
          {
            id: "starkeep-abort-incomplete-multipart",
            status: "Enabled",
            filter: {},
            abortIncompleteMultipartUpload: { daysAfterInitiation: 7 },
          },
          // `starkeep update --cleanup` deletes the files of the layout before
          // common-data/. The bucket keeps each deleted version, so a mistake
          // can be undone for 30 days, and this rule then frees the storage.
          // S3 does it, so no role may delete a version.
          {
            id: "starkeep-expire-old-layout",
            status: "Enabled",
            filter: { prefix: OLD_COMMON_DATA_KEY_PREFIX },
            noncurrentVersionExpiration: { noncurrentDays: OLD_LAYOUT_RECOVERY_DAYS },
            expiration: { expiredObjectDeleteMarker: true },
          },
        ],
      });
    }

    // NOTE: the files bucket policy is defined AFTER the CloudFront distribution
    // below, because it must also admit the distribution (via OAC) to read
    // common-data/* objects — and S3 permits only one policy document per bucket, so
    // both the cross-app Deny and the CloudFront Allow live in that single
    // resource. See `${ctx.stackPrefix}-files-policy` further down.

    // Browser uploads/downloads go directly to S3 via presigned URLs from the
    // photos app served at the API Gateway origin, so the bucket itself must
    // answer CORS preflights. Mirrors the gateway's `allowOrigins: ["*"]`.
    new aws.s3.BucketCorsConfigurationV2(`${ctx.stackPrefix}-files-cors`, {
      bucket: bucket.id,
      corsRules: [
        {
          allowedMethods: ["GET", "PUT", "HEAD"],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          exposeHeaders: ["ETag"],
          maxAgeSeconds: 3000,
        },
      ],
    });

    // -----------------------------------------------------------------------
    // Lambda log group
    // -----------------------------------------------------------------------
    const lambdaName = `${ctx.stackPrefix}-app-cloud-data-server-api`;

    const logGroup = new aws.cloudwatch.LogGroup("api-log-group", {
      name: `/aws/lambda/${lambdaName}`,
      retentionInDays: 14,
      tags: {
        "starkeep:managed": "true",
        "starkeep:appId": "cloud-data-server",
      },
    });

    // -----------------------------------------------------------------------
    // Lambda function
    // -----------------------------------------------------------------------
    const dispatcherName = `${ctx.stackPrefix}-app-cloud-data-server-dispatcher`;
    // The broker's environment, which the job dispatcher shares: it reads the
    // same database, keys and pools as the broker.
    const brokerEnv = {
      AURORA_ENDPOINT: auroraHostname,
      S3_BUCKET: bucket.bucket,
      STACK_PREFIX: ctx.stackPrefix,
      STARKEEP_APP_ID: "cloud-data-server",
      STARKEEP_STACK_PREFIX: ctx.stackPrefix,
      // The broker requires an end-user credential on every data-plane
      // call and verifies the ID token against this pool's JWKS. With
      // these unset it cannot verify anyone, and it refuses rather than
      // admitting — so a missing value here is an outage, not a hole.
      STARKEEP_USER_POOL_ID: ctx.userPoolId,
      STARKEEP_USER_POOL_CLIENT_ID: ctx.cloudAppsUserPoolClientId,
      // The device client, whose tokens alone admit a signed-in
      // desktop. Unset turns device sign-in off, never on.
      STARKEEP_DEVICE_USER_POOL_CLIENT_ID: ctx.deviceUserPoolClientId,
      // The mobile-apps client, whose tokens need an attested key's
      // signature. Unset turns mobile sign-in off, never on.
      STARKEEP_MOBILE_USER_POOL_CLIENT_ID: ctx.mobileAppsUserPoolClientId,
      // The connectors client, behind the consent and connections
      // pages. Unset turns delegated access off, never on.
      STARKEEP_CONNECTORS_USER_POOL_CLIENT_ID: ctx.connectorsUserPoolClientId,
      // Where /auth/start sends a browser to sign in.
      STARKEEP_COGNITO_DOMAIN: ctx.cognitoDomain,
      // Part B: SSM SecureString holding { keyPairId, domain, privateKey }
      // for signing common-data file CloudFront URLs. Name only — the Lambda
      // reads and caches the value once per warm container.
      CLOUDFRONT_SIGNING_PARAM: cloudfrontSigningParamName,
      // SSM SecureString holding the delegation signing key's PEM. Name
      // only, as above.
      DELEGATION_SIGNING_PARAM: delegationSigningParamName,
      // SSM parameter naming connect.<domain> while the consent pages answer
      // there. Name only: it is absent on a cloud without its own domain, and
      // the installer writes and deletes it without a deploy.
      CONNECT_ADDRESS_PARAM: connectAddressParameterName(ctx.stackPrefix),
      // SSM parameter naming auth.<domain> while the sign-in page answers
      // there. Name only, as above. Unset on a cloud without its own domain,
      // which then reads nothing.
      ...(ctx.customDomain && !ctx.customDomain.detached
        ? { SIGN_IN_ADDRESS_PARAM: signInAddressParameterName(ctx.stackPrefix) }
        : {}),
      // CloudFront's origin header (STA-95). A browser key's exchange reads
      // the edge's host-mode header to find the session cookie, and trusts it
      // only on a request that carries this value. Both functions already hold
      // the delegation key it derives from.
      STARKEEP_ORIGIN_SECRET: originSecret,
      // Forwarded only when the installer process sets it (the Tier-3
      // e2e suite does, to shorten the broker's HMAC secret cache).
      // Absent in real installs → broker keeps its 5-min default.
      ...(process.env.HMAC_CACHE_TTL_MS !== undefined
        ? { HMAC_CACHE_TTL_MS: process.env.HMAC_CACHE_TTL_MS }
        : {}),
    };
    // -----------------------------------------------------------------------
    // Push sync: the notice authorizer (STA-353)
    // -----------------------------------------------------------------------
    //
    // Only with the bootstrap's `push` capability, because the authorizer's
    // create needs the foundational boundary's IoT grants. Without it the
    // broker gets no notice environment and offers devices no notices, so
    // they keep their timers.
    //
    // The authorizer is a third function in the broker's bundle and on the
    // broker's role, as the dispatcher is: the boundary forbids this program
    // to create a role. IoT Core invokes it on every CONNECT that names
    // `<prefix>-push`. Token signing is off, because the ticket carries its
    // own HMAC. Nothing here sets an account-wide IoT setting: no default
    // authorizer, logging options, retained messages or registry entries.
    //
    // The ticket key derives from the delegation key, as the origin secret
    // does, and reaches only the broker, which issues tickets, and the
    // authorizer, which verifies them.
    const pushEnv: Record<string, pulumi.Input<string>> = {};
    if (ctx.push) {
      const pushAuthName = `${ctx.stackPrefix}-app-cloud-data-server-pushauth`;
      const authorizerName = `${ctx.stackPrefix}-push`;
      const ticketKey = pulumi.secret(
        delegationKey.privateKeyPem.apply((pem) =>
          createHmac("sha256", pem).update(TICKET_KEY_LABEL).digest("base64url"),
        ),
      );
      const pushAuthLogGroup = new aws.cloudwatch.LogGroup("push-auth-log-group", {
        name: `/aws/lambda/${pushAuthName}`,
        retentionInDays: 14,
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      });
      const pushAuthFn = new aws.lambda.Function(
        "push-auth",
        {
          name: pushAuthName,
          role: ctx.appRoleArn,
          runtime: aws.lambda.Runtime.NodeJS24dX,
          handler: "push-authorizer.handler",
          code: new pulumi.asset.FileArchive(ctx.distZipPath),
          sourceCodeHash: ctx.bundleHash,
          memorySize: 128,
          timeout: 5,
          environment: {
            variables: {
              STARKEEP_STACK_PREFIX: ctx.stackPrefix,
              STARKEEP_AWS_ACCOUNT_ID: ctx.accountId,
              STARKEEP_PUSH_TICKET_KEY: ticketKey,
            },
          },
          tags: {
            "starkeep:managed": "true",
            "starkeep:appId": "cloud-data-server",
          },
        },
        { dependsOn: [pushAuthLogGroup] },
      );
      const pushAuthorizer = new aws.iot.Authorizer(authorizerName, {
        name: authorizerName,
        authorizerFunctionArn: pushAuthFn.arn,
        signingDisabled: true,
        status: "ACTIVE",
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      });
      new aws.lambda.Permission("push-auth-invoke", {
        action: "lambda:InvokeFunction",
        function: pushAuthFn.name,
        principal: "iot.amazonaws.com",
        sourceArn: pushAuthorizer.arn,
      });
      const endpoint = aws.iot.getEndpointOutput({ endpointType: "iot:Data-ATS" });
      pushEnv.STARKEEP_PUSH_ENDPOINT = endpoint.endpointAddress;
      pushEnv.STARKEEP_PUSH_AUTHORIZER = authorizerName;
      pushEnv.STARKEEP_PUSH_TICKET_KEY = ticketKey;
      // Forwarded only when the installer process sets it (the Tier-3 e2e
      // suite does, to shorten each ticket). Absent in real installs.
      if (process.env.STARKEEP_PUSH_TICKET_SECONDS !== undefined) {
        pushEnv.STARKEEP_PUSH_TICKET_SECONDS = process.env.STARKEEP_PUSH_TICKET_SECONDS;
      }
    }

    const fn = new aws.lambda.Function(
      "api",
      {
        name: lambdaName,
        role: ctx.appRoleArn,
        runtime: aws.lambda.Runtime.NodeJS24dX,
        handler: "api-handler.handler",
        code: new pulumi.asset.FileArchive(ctx.distZipPath),
        sourceCodeHash: ctx.bundleHash,
        memorySize: 256,
        timeout: 30,
        // Hard ceiling on concurrent broker copies → bounds parallel DSQL/S3
        // work and thus worst-case spend-per-second. See guardrail note above.
        //
        // TEMPORARILY DISABLED: a fresh AWS account defaults to a total Lambda
        // concurrency limit of 10, and AWS refuses any reservation that would
        // drop unreserved concurrency below its floor of 10 — so on a default
        // account you can't reserve *any* concurrency (need account limit ≥
        // reserved + 10). Setting this 400s the install (InvalidParameterValue).
        // Re-enable once we require/raise the account concurrency quota. The
        // gateway throttle below still bounds the request rate in the meantime.
        // reservedConcurrentExecutions: LAMBDA_RESERVED_CONCURRENCY,
        environment: {
          variables: {
            ...brokerEnv,
            // The job dispatcher, which a user's "run now" hands its run to.
            STARKEEP_DISPATCHER_FUNCTION: dispatcherName,
            // Push sync's endpoint, authorizer and ticket key, or nothing.
            ...pushEnv,
          },
        },
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      },
      { dependsOn: [logGroup] },
    );

    // -----------------------------------------------------------------------
    // Scheduled jobs: the dispatcher and its five-minute tick
    // -----------------------------------------------------------------------
    //
    // A second function in the broker's bundle and on the broker's role: the
    // foundational boundary lets this program pass only that role to Lambda,
    // and the role already holds the delegation signing key, so the
    // dispatcher's power to invoke app functions adds no reach a token the
    // role could mint would not already give it. The tick is a scheduled
    // EventBridge rule rather than an EventBridge Scheduler schedule, which
    // would need an IAM role of its own that the boundary forbids this
    // program to create. Due times live in DSQL, so the rule never changes.
    const dispatcherLogGroup = new aws.cloudwatch.LogGroup("dispatcher-log-group", {
      name: `/aws/lambda/${dispatcherName}`,
      retentionInDays: 14,
      tags: {
        "starkeep:managed": "true",
        "starkeep:appId": "cloud-data-server",
      },
    });
    const dispatcherFn = new aws.lambda.Function(
      "dispatcher",
      {
        name: dispatcherName,
        role: ctx.appRoleArn,
        runtime: aws.lambda.Runtime.NodeJS24dX,
        handler: "dispatcher.handler",
        code: new pulumi.asset.FileArchive(ctx.distZipPath),
        sourceCodeHash: ctx.bundleHash,
        memorySize: 256,
        // Lambda's maximum. The dispatcher waits for each run's answer, so a
        // job's handler may declare at most 840 s (admin-manifest's
        // validateManifest), which leaves a minute to record the outcome.
        timeout: 900,
        environment: { variables: brokerEnv },
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      },
      { dependsOn: [dispatcherLogGroup] },
    );
    // No retries: the next tick replaces a retry, and a retried manual run
    // would find its lease already released.
    new aws.lambda.FunctionEventInvokeConfig("dispatcher-invoke-config", {
      functionName: dispatcherFn.name,
      maximumRetryAttempts: 0,
    });
    const jobsTick = new aws.cloudwatch.EventRule("jobs-tick", {
      name: `${ctx.stackPrefix}-jobs-tick`,
      description: "Wakes the Starkeep job dispatcher, which runs each due job enrollment.",
      scheduleExpression: JOBS_TICK_SCHEDULE,
      tags: {
        "starkeep:managed": "true",
        "starkeep:appId": "cloud-data-server",
      },
    });
    const jobsTickPermission = new aws.lambda.Permission("jobs-tick-invoke", {
      action: "lambda:InvokeFunction",
      function: dispatcherFn.name,
      principal: "events.amazonaws.com",
      sourceArn: jobsTick.arn,
    });
    new aws.cloudwatch.EventTarget(
      "jobs-tick-target",
      { rule: jobsTick.name, arn: dispatcherFn.arn },
      { dependsOn: [jobsTickPermission] },
    );

    // -----------------------------------------------------------------------
    // Availability maintenance — S3 event notifications
    // -----------------------------------------------------------------------
    //
    // This is what makes `availability` mean anything. Without it every record
    // reports whatever it was written as, forever: an archived original would
    // still claim to be instantly readable, and the 409 that protects callers
    // from a silent twelve-hour stall would never fire.
    //
    // Only the event kinds that change *readability* are subscribed. Object
    // creation is deliberately not among them — a newly written object is
    // instant, which is already the default for a key with no stored row, so
    // subscribing would write a row per upload to record something nothing
    // needed told. The one exception is a deployment that sends change
    // notices, which hears of each landed object to send its bytes notice and
    // still writes no row for it (see the entries below).
    //
    // Delivered straight to the same Lambda rather than through SNS or SQS: the
    // handler is idempotent (observations carry their own timestamp and older
    // ones are discarded), so at-least-once delivery needs no deduplication,
    // and a queue would add a component whose only job is holding events for a
    // consumer that is already warm.
    //
    // Deliberately NOT gated on ctx.ephemeral. Nothing here obstructs teardown
    // — a notification config and an inventory config are deleted with the
    // bucket — and gating them would keep the only suite that runs a real install
    // from exercising the IAM grants they need, so a missing one, such as
    // s3:PutInventoryConfiguration, would first show on a person's cloud.
    const s3InvokePermission = new aws.lambda.Permission(`${ctx.stackPrefix}-files-notify-invoke`, {
      action: "lambda:InvokeFunction",
      function: fn.name,
      principal: "s3.amazonaws.com",
      sourceArn: bucket.arn,
    });

    // With notices, each landed object reaches the broker through the alias
    // `notices`, whose invoke config drops an event that throttling held
    // past a minute and never retries one. A lost bytes notice costs only a
    // delay, which the device's next catch-up heals,
    // while Lambda's default of retries for up to six hours would keep
    // an import's events competing with members' requests long after it ends.
    // The availability events above keep the function's default retries,
    // because a lost one leaves a wrong availability row.
    const noticeTarget = ctx.push
      ? (() => {
          const alias = new aws.lambda.Alias("notices-alias", {
            name: "notices",
            functionName: fn.name,
            functionVersion: "$LATEST",
          });
          new aws.lambda.FunctionEventInvokeConfig("notices-invoke-config", {
            functionName: fn.name,
            qualifier: alias.name,
            maximumRetryAttempts: 0,
            maximumEventAgeInSeconds: LANDED_OBJECT_EVENT_MAX_AGE_SECONDS,
          });
          const permission = new aws.lambda.Permission(
            `${ctx.stackPrefix}-files-notify-notices-invoke`,
            {
              action: "lambda:InvokeFunction",
              function: fn.name,
              qualifier: alias.name,
              principal: "s3.amazonaws.com",
              sourceArn: bucket.arn,
            },
          );
          return { arn: alias.arn, permission };
        })()
      : null;

    new aws.s3.BucketNotification(
      `${ctx.stackPrefix}-files-notify`,
      {
        bucket: bucket.id,
        lambdaFunctions: [
          {
            lambdaFunctionArn: fn.arn,
            events: [
              // A lifecycle transition into Deep Archive is the moment an
              // object stops being readable.
              "s3:LifecycleTransition",
              // A thaw finished; a temporary readable copy now exists.
              "s3:ObjectRestore:Completed",
              // The thawed copy lapsed and the object is archived again.
              // Without this an object reads as available forever after one
              // restore — the failure mode that looks fine right up until
              // someone opens it months later.
              "s3:ObjectRestore:Delete",
            ],
            filterPrefix: COMMON_DATA_KEY_PREFIX,
          },
          {
            // The daily inventory report landing. Keyed on the checksum file
            // because S3 writes the data files first and the checksum last,
            // so anything else would trigger ingestion of a partial report.
            //
            // A separate entry rather than widening the prefix above: these
            // are different events about different things, and one filter
            // covering both would deliver every common-data object creation too.
            lambdaFunctionArn: fn.arn,
            events: ["s3:ObjectCreated:*"],
            filterPrefix: INVENTORY_PREFIX,
            filterSuffix: "manifest.checksum",
          },
          // With notices (STA-353): every object that lands in the common
          // or the app-private namespace, so the broker sends the channel's
          // bytes notice the moment a file's bytes are in the cloud. The
          // broker writes no availability row for a created object, and holds
          // the notices to one per library and channel every five seconds.
          // Without notices nothing needs the event, so a deployment without
          // the capability pays no invocation per upload.
          ...(noticeTarget
            ? [
                {
                  lambdaFunctionArn: noticeTarget.arn,
                  events: ["s3:ObjectCreated:*"],
                  filterPrefix: COMMON_DATA_KEY_PREFIX,
                },
                {
                  lambdaFunctionArn: noticeTarget.arn,
                  events: ["s3:ObjectCreated:*"],
                  // `apps/<appId>/<userId>/syncable/...`, an app's own files.
                  filterPrefix: "apps/",
                },
              ]
            : []),
        ],
      },
      // S3 validates that it may invoke the function while *creating* the
      // notification, so the permission must exist first or the apply fails
      // with an unhelpful "unable to validate the following destination".
      {
        dependsOn: noticeTarget
          ? [s3InvokePermission, noticeTarget.permission]
          : [s3InvokePermission],
      },
    );

    // NOTE: the daily S3 Inventory that backstops availability is created
    // AFTER the files bucket policy further down, because S3 will only deliver
    // a report into a bucket whose policy admits the inventory service — see
    // `${ctx.stackPrefix}-files-inventory` below.

    // -----------------------------------------------------------------------
    // API Gateway v2 + Cognito JWT authorizer + explicit reserved sub-namespaces
    //
    // The cloud-data-server lambda is reached via:
    //   - OPTIONS /{proxy+}             (CORS preflight, no auth)
    //   - GET     /health               (public liveness check)
    //   - GET     /apps/{appId}/health  (per-app authenticated health)
    //   - GET     /auth/config, /apps/{appId}/deployment/settings
    //   - GET     /auth/start, /auth/callback, /auth/sign-out, /auth/signed-out
    //   - ANY     /apps/{appId}/data/{proxy+}
    //   - ANY     /apps/{appId}/files/{proxy+}
    //   - ANY     /apps/{appId}/sync/{proxy+}
    //   - GET     /apps/starkeep-drive/account
    //   - POST    /apps/{appId}/push/ticket (only with notices, STA-353)
    //
    // These routes claim the reserved data-plane sub-namespaces on the shared
    // gateway. APIGW v2 picks the most-specific match, so an app's own
    // `GET /apps/{appId}/{proxy+}` (e.g. photos static site) still serves UI
    // paths but loses to these routes for `data`, `files`, `sync`, `health`.
    // No `$default` — stray traffic gets an APIGW 404 without invoking lambda.
    // -----------------------------------------------------------------------
    const api = new aws.apigatewayv2.Api(`${ctx.stackPrefix}-gateway`, {
      name: `${ctx.stackPrefix}-gateway`,
      protocolType: "HTTP",
      corsConfiguration: {
        allowOrigins: ["*"],
        allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowHeaders: [
          "Content-Type",
          "Authorization",
          "X-Starkeep-App-Id",
          "X-Starkeep-App-Sig",
          "X-Starkeep-App-Ts",
          // A device above sync version 1 names its version (STA-295).
          "Starkeep-Sync-Version",
        ],
      },
      tags: {
        "starkeep:managed": "true",
        "starkeep:appId": "cloud-data-server",
      },
    });

    const authorizer = new aws.apigatewayv2.Authorizer("cognito-jwt", {
      apiId: api.id,
      authorizerType: "JWT",
      identitySources: ["$request.header.Authorization"],
      jwtConfiguration: {
        audiences: [ctx.cloudAppsUserPoolClientId],
        issuer: `https://cognito-idp.${ctx.region}.amazonaws.com/${ctx.userPoolId}`,
      },
      name: "cognitoJwt",
    });

    // -----------------------------------------------------------------------
    // Session authorizer — the gate in front of every browser app
    // -----------------------------------------------------------------------
    //
    // The JWT authorizer above reads a bare token from `Authorization`, which a
    // browser navigating to a URL cannot send. A REQUEST authorizer reads any
    // header, `Cookie` included, so the gateway gates a browser app itself and
    // does not depend on the app's own middleware.
    //
    // Same artifact as the broker, different entry point: it deploys and
    // versions with the code it guards rather than being a second thing to
    // remember to rebuild.
    // Named under the same `${stackPrefix}-app-cloud-data-server-*` prefix as
    // the broker, because that prefix is not a readability convention: it is
    // the resource pattern in the install temp policy, in the foundational
    // permissions boundary, and in the role's own log-write grant — and it is
    // what teardown sweeps. A name outside it cannot be created, could not
    // write a log line if it were, and would survive the teardown that is
    // supposed to remove it.
    const sessionAuthLambdaName = `${ctx.stackPrefix}-app-cloud-data-server-session-authorizer`;

    const sessionAuthLogGroup = new aws.cloudwatch.LogGroup("session-auth-log-group", {
      name: `/aws/lambda/${sessionAuthLambdaName}`,
      retentionInDays: 14,
      tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
    });

    const sessionAuthFn = new aws.lambda.Function(
      "session-authorizer",
      {
        name: sessionAuthLambdaName,
        role: ctx.appRoleArn,
        runtime: aws.lambda.Runtime.NodeJS24dX,
        handler: "session-authorizer.handler",
        code: new pulumi.asset.FileArchive(ctx.distZipPath),
        sourceCodeHash: ctx.bundleHash,
        memorySize: 128,
        // It verifies a signature against a cached JWKS. The only slow path is
        // the first fetch in a cold container.
        timeout: 5,
        environment: {
          variables: {
            STARKEEP_USER_POOL_ID: ctx.userPoolId,
            STARKEEP_USER_POOL_CLIENT_ID: ctx.cloudAppsUserPoolClientId,
            // An app's pages load through CloudFront only.
            STARKEEP_ORIGIN_SECRET: originSecret,
          },
        },
        tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
      },
      { dependsOn: [sessionAuthLogGroup] },
    );

    new aws.lambda.Permission("session-authorizer-invoke", {
      action: "lambda:InvokeFunction",
      function: sessionAuthFn.name,
      principal: "apigateway.amazonaws.com",
      sourceArn: pulumi.interpolate`${api.executionArn}/authorizers/*`,
    });

    const sessionAuthorizer = new aws.apigatewayv2.Authorizer("session-cookie", {
      apiId: api.id,
      authorizerType: "REQUEST",
      authorizerPayloadFormatVersion: "2.0",
      enableSimpleResponses: true,
      // The origin header too, so the gateway refuses a request that skipped
      // CloudFront before invoking anything, and a decision cached for a
      // CloudFront request never answers for the same cookie sent straight to
      // the execute-api hostname. The host mode and the fetch context, which
      // the edge sets on every request, because the decision depends on them:
      // which cookie name counts, and whether a page on another site sent the
      // request (STA-95). A cached allow must never answer for the same cookie
      // on another kind of host or from another site.
      identitySources: [
        "$request.header.Cookie",
        `$request.header.${ORIGIN_HEADER}`,
        `$request.header.${HOST_MODE_HEADER}`,
        `$request.header.${FETCH_CONTEXT_HEADER}`,
      ],
      // Caches the decision per distinct Cookie header, so a signed-in session
      // costs one authorizer invocation per window rather than one per request
      // — which matters against an account concurrency limit of ten.
      authorizerResultTtlInSeconds: 300,
      authorizerUri: sessionAuthFn.invokeArn,
      name: "sessionCookie",
    });

    // -----------------------------------------------------------------------
    // Origin and delegated authorizers
    // -----------------------------------------------------------------------
    //
    // The origin authorizer sits on every route an app answers before sign-in
    // (`publicPaths`). Those routes check no user, and without this check an
    // app's page and script would load on the execute-api hostname, where the
    // consent pages live. Its identity source is the origin header alone, so
    // a request without the header is refused before any invocation, and the
    // gateway caches one decision for all CloudFront traffic.
    //
    // The delegated authorizer sits on app routes declared `auth: "delegated"`
    // and verifies a delegation token with the public key alone. The route key
    // is an identity source, so a cached approval never crosses apps.
    //
    // Same artifact and naming rules as the session authorizer above.
    const originAuthLambdaName = `${ctx.stackPrefix}-app-cloud-data-server-origin-authorizer`;
    const delegatedAuthLambdaName = `${ctx.stackPrefix}-app-cloud-data-server-delegated-authorizer`;

    const originAuthLogGroup = new aws.cloudwatch.LogGroup("origin-auth-log-group", {
      name: `/aws/lambda/${originAuthLambdaName}`,
      retentionInDays: 14,
      tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
    });
    const delegatedAuthLogGroup = new aws.cloudwatch.LogGroup("delegated-auth-log-group", {
      name: `/aws/lambda/${delegatedAuthLambdaName}`,
      retentionInDays: 14,
      tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
    });

    const originAuthFn = new aws.lambda.Function(
      "origin-authorizer",
      {
        name: originAuthLambdaName,
        role: ctx.appRoleArn,
        runtime: aws.lambda.Runtime.NodeJS24dX,
        handler: "origin-authorizer.handler",
        code: new pulumi.asset.FileArchive(ctx.distZipPath),
        sourceCodeHash: ctx.bundleHash,
        memorySize: 128,
        timeout: 5,
        environment: { variables: { STARKEEP_ORIGIN_SECRET: originSecret } },
        tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
      },
      { dependsOn: [originAuthLogGroup] },
    );
    const delegatedAuthFn = new aws.lambda.Function(
      "delegated-authorizer",
      {
        name: delegatedAuthLambdaName,
        role: ctx.appRoleArn,
        runtime: aws.lambda.Runtime.NodeJS24dX,
        handler: "delegated-authorizer.handler",
        code: new pulumi.asset.FileArchive(ctx.distZipPath),
        sourceCodeHash: ctx.bundleHash,
        memorySize: 128,
        timeout: 5,
        environment: {
          variables: {
            STARKEEP_ORIGIN_SECRET: originSecret,
            STARKEEP_DELEGATION_PUBLIC_KEY: delegationKey.publicKeyPem,
          },
        },
        tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
      },
      { dependsOn: [delegatedAuthLogGroup] },
    );

    for (const [name, fnRef] of [
      ["origin-authorizer-invoke", originAuthFn],
      ["delegated-authorizer-invoke", delegatedAuthFn],
    ] as const) {
      new aws.lambda.Permission(name, {
        action: "lambda:InvokeFunction",
        function: fnRef.name,
        principal: "apigateway.amazonaws.com",
        sourceArn: pulumi.interpolate`${api.executionArn}/authorizers/*`,
      });
    }

    const originAuthorizer = new aws.apigatewayv2.Authorizer("origin-header", {
      apiId: api.id,
      authorizerType: "REQUEST",
      authorizerPayloadFormatVersion: "2.0",
      enableSimpleResponses: true,
      identitySources: [`$request.header.${ORIGIN_HEADER}`],
      authorizerResultTtlInSeconds: 300,
      authorizerUri: originAuthFn.invokeArn,
      name: "originHeader",
    });

    const delegatedAuthorizer = new aws.apigatewayv2.Authorizer("delegation-token", {
      apiId: api.id,
      authorizerType: "REQUEST",
      authorizerPayloadFormatVersion: "2.0",
      enableSimpleResponses: true,
      identitySources: [
        "$request.header.Authorization",
        `$request.header.${ORIGIN_HEADER}`,
        "$context.routeKey",
      ],
      // Short: a revoked token keeps reaching app code until the cached
      // decision ends, though never data.
      authorizerResultTtlInSeconds: 60,
      authorizerUri: delegatedAuthFn.invokeArn,
      name: "delegationToken",
    });

    // Lambda integration
    const integration = new aws.apigatewayv2.Integration("api-integration", {
      apiId: api.id,
      integrationType: "AWS_PROXY",
      integrationUri: fn.invokeArn,
      payloadFormatVersion: "2.0",
    });

    // Permit API Gateway to invoke the Lambda
    new aws.lambda.Permission("api-invoke", {
      action: "lambda:InvokeFunction",
      function: fn.name,
      principal: "apigateway.amazonaws.com",
      sourceArn: pulumi.interpolate`${api.executionArn}/*/*`,
    });

    // OPTIONS catch-all (no auth, for CORS preflight)
    new aws.apigatewayv2.Route("options-proxy", {
      apiId: api.id,
      routeKey: "OPTIONS /{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // Public liveness check (no auth)
    new aws.apigatewayv2.Route("route-root-health", {
      apiId: api.id,
      routeKey: "GET /health",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // Per-app health endpoint. App identity is established by the handler's
    // HMAC verifier (X-Starkeep-App-Id + X-Starkeep-App-Sig against the SSM
    // SecureString at /${stackPrefix}/app-creds/${appId}) or a signed-in
    // device's token, not by the gateway's JWT authorizer. Every data route
    // past this one also names a user — the token's `sub` — and acts on that
    // user's data alone; the handler, not the gateway, checks both.
    new aws.apigatewayv2.Route("route-app-health", {
      apiId: api.id,
      routeKey: "GET /apps/{appId}/health",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // How a device signs in: public, and answered before any app path is
    // parsed. CloudFront's default behavior forwards it, and its viewer
    // function leaves every path outside /apps/* alone.
    new aws.apigatewayv2.Route("route-auth-config", {
      apiId: api.id,
      routeKey: `GET ${AUTH_CONFIG_ROUTE}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // The platform's sign-in pages for cloud apps. Public, like /auth/config:
    // each one only redirects, to the managed login page or back to an app,
    // and sets or clears that app's session cookies. Outside /apps/*, so no
    // app's own routes can shadow them.
    for (const [name, path] of [
      ["route-auth-start", AUTH_START_ROUTE],
      ["route-auth-callback", AUTH_CALLBACK_ROUTE],
      // Where a sign-in to an app on its own address finishes (STA-95).
      ["route-auth-complete", AUTH_COMPLETE_ROUTE],
      ["route-auth-sign-out", AUTH_SIGN_OUT_ROUTE],
      ["route-auth-signed-out", AUTH_SIGNED_OUT_ROUTE],
    ] as const) {
      new aws.apigatewayv2.Route(name, {
        apiId: api.id,
        routeKey: `GET ${path}`,
        target: pulumi.interpolate`integrations/${integration.id}`,
      });
    }

    // The consent and connections pages, where a user grants an outside
    // client access and ends it, the authorization and token endpoints of
    // OAuth for MCP clients, and the public keys. No authorizer: the pages
    // sign the user in through the managed login page themselves, and the
    // token endpoint checks the code or refresh token it receives. The broker
    // answers them only on the execute-api hostname, refusing any request that
    // carries the CloudFront origin header, so they never load beside app
    // script. Outside /apps/*, so no app route can shadow them.
    const consentRoutes = CONSENT_ROUTES.map(
      ({ name, method, path }) =>
        new aws.apigatewayv2.Route(`route-${name}`, {
          apiId: api.id,
          routeKey: `${method} ${path}`,
          target: pulumi.interpolate`integrations/${integration.id}`,
        }),
    );

    // Discovery for MCP clients. No authorizer: the documents are public. The
    // broker answers the protected resource metadata through CloudFront only,
    // and the authorization server metadata on this gateway's hostname and on
    // connect.<domain>.
    const oauthRoutes = (
      [
        ["route-oauth-protected-resource", OAUTH_PRM_ROUTE_KEY],
        ["route-oauth-authorization-server", `GET ${OAUTH_AS_METADATA_ROUTE}`],
      ] as const
    ).map(
      ([name, routeKey]) =>
        new aws.apigatewayv2.Route(name, {
          apiId: api.id,
          routeKey,
          target: pulumi.interpolate`integrations/${integration.id}`,
        }),
    );

    // What a public link opens, for anyone holding the link: its items page,
    // the redirect to its file, and the picture that a chat shows. No
    // authorizer: the link token is the credential, and the handler checks it
    // before it assumes any role. Outside /apps/*, so the post-install probe of
    // an app's data mount (which fails an install when anything there answers
    // anonymously) never sees it, and no app route can shadow it. The handler
    // knows the addresses, and answers any other path 404 without a lookup.
    const publicShareRoute = new aws.apigatewayv2.Route("route-public-share", {
      apiId: api.id,
      routeKey: PUBLIC_SHARE_ROUTE_KEY,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // The page of a public link, where only CloudFront asks (`linkPages` below).
    const linkPageRoute = new aws.apigatewayv2.Route("route-public-link-page", {
      apiId: api.id,
      routeKey: LINK_PAGE_ROUTE_KEY,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    const stage = new aws.apigatewayv2.Stage(
      `${ctx.stackPrefix}-gateway-stage`,
      {
        apiId: api.id,
        name: "$default",
        autoDeploy: true,
        // Stage-wide request throttle. Applies to every route (the public
        // /health and OPTIONS preflight as well as the HMAC-gated data plane),
        // so it bounds Lambda invocations regardless of which surface is hit.
        // See guardrail note at the top of the file.
        defaultRouteSettings: {
          throttlingRateLimit: GATEWAY_THROTTLE_RATE_LIMIT,
          throttlingBurstLimit: GATEWAY_THROTTLE_BURST_LIMIT,
        },
        // The OAuth endpoints answer anonymous callers, and each call can
        // reach DSQL, Cognito or a client's metadata URL. A tighter limit
        // keeps a flood there from taking the account's few concurrent
        // Lambda slots from every app. Public links answer anonymous callers
        // too, and get the same.
        routeSettings: [
          ...OAUTH_THROTTLED_ROUTE_KEYS.map((routeKey) => ({
            routeKey,
            throttlingRateLimit: OAUTH_THROTTLE_RATE_LIMIT,
            throttlingBurstLimit: OAUTH_THROTTLE_BURST_LIMIT,
          })),
          ...[PUBLIC_SHARE_ROUTE_KEY, LINK_PAGE_ROUTE_KEY].map((routeKey) => ({
            routeKey,
            throttlingRateLimit: PUBLIC_SHARE_THROTTLE_RATE_LIMIT,
            throttlingBurstLimit: PUBLIC_SHARE_THROTTLE_BURST_LIMIT,
          })),
        ],
        tags: {
          "starkeep:managed": "true",
          "starkeep:appId": "cloud-data-server",
        },
      },
      // A route setting names a route that must already exist.
      { dependsOn: [...oauthRoutes, ...consentRoutes, publicShareRoute, linkPageRoute] },
    );

    // A mobile app registers its attested key here. Drive's path, because the
    // key then signs Drive-channel requests; the handler answers it before
    // the gate.
    new aws.apigatewayv2.Route("route-mobile-keys", {
      apiId: api.id,
      routeKey: `POST /apps/{appId}${MOBILE_KEYS_ROUTE}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // An app's server registers a browser's offline-copy key here, for its
    // signed-in member (STA-95). The handler checks the app's signature and
    // the member's token.
    new aws.apigatewayv2.Route("route-browser-keys", {
      apiId: api.id,
      routeKey: `POST /apps/{appId}${BROWSER_KEYS_ROUTE}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // The deployment's settings. The handler answers for Starkeep Drive only,
    // before any role is assumed.
    new aws.apigatewayv2.Route("route-deployment-settings", {
      apiId: api.id,
      routeKey: `GET /apps/{appId}${DEPLOYMENT_SETTINGS_ROUTE}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // What a signed-in computer's account may use (STA-634). The key names Drive
    // and no {appId}, so an app keeps its own page at /account.
    new aws.apigatewayv2.Route("route-device-account", {
      apiId: api.id,
      routeKey: `GET /apps/${DRIVE_CHANNEL_ID}${DEVICE_ACCOUNT_ROUTE}`,
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // A device's notice ticket (STA-353). The handler admits the caller
    // through its branch's own checks. Only a deployment with notices has
    // the route; elsewhere the gateway answers 404 without invoking lambda.
    if (ctx.push) {
      new aws.apigatewayv2.Route("route-push-ticket", {
        apiId: api.id,
        routeKey: `POST /apps/{appId}${PUSH_TICKET_ROUTE}`,
        target: pulumi.interpolate`integrations/${integration.id}`,
      });
    }

    // Reserved data-plane sub-namespaces. {appId} is a path variable purely
    // for APIGW route specificity — the handler parses appId from rawPath
    // itself and does not read event.pathParameters. All four routes rely on
    // the handler's HMAC verifier for identity; no gateway authorizer.
    new aws.apigatewayv2.Route("route-data-proxy", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/data/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    new aws.apigatewayv2.Route("route-files-proxy", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/files/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    new aws.apigatewayv2.Route("route-sync-proxy", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/sync/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // Step 2: cloud-side /app-data/* surface (mirrors local-data-server's
    // /app-data/db/<table> and /app-data/files/<key> routes). Handler logic
    // lives in api-handler.ts; this route is what makes it reachable through
    // the gateway. Identity gated by the HMAC verifier, same as the others.
    new aws.apigatewayv2.Route("route-app-data-proxy", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/app-data/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // An app's scheduled jobs, for its own server acting for the signed-in
    // user: the list and "run now". The handler checks the app's signature
    // and the user's token.
    new aws.apigatewayv2.Route("route-app-jobs", {
      apiId: api.id,
      routeKey: "GET /apps/{appId}/jobs",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });
    new aws.apigatewayv2.Route("route-app-job-run", {
      apiId: api.id,
      routeKey: "POST /apps/{appId}/jobs/{name}/run",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // A user's credential vault for one app: the list, and one secret by
    // name. The handler decides who may call what (vault-routes.ts).
    new aws.apigatewayv2.Route("route-app-vault", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/vault",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });
    new aws.apigatewayv2.Route("route-app-vault-secret", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/vault/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // The path where the dispatcher runs an app's job,
    // /apps/<appId>/_starkeep/jobs/<name>, belongs to the platform. The
    // dispatcher invokes the app's function directly, so this route only
    // keeps an app's own catch-all from receiving the path from outside: the
    // broker answers 404.
    new aws.apigatewayv2.Route("route-app-reserved", {
      apiId: api.id,
      routeKey: "ANY /apps/{appId}/_starkeep/{proxy+}",
      target: pulumi.interpolate`integrations/${integration.id}`,
    });

    // -----------------------------------------------------------------------
    // CloudFront distribution (platform-owned) — Part A: app static assets
    //
    // Puts an edge cache in front of the shared API Gateway so each cloud app's
    // JS/CSS/HTML (served under /apps/{appId}/*) is cached at the edge
    // instead of costing a Lambda invocation per request. Lives in this stack
    // so `pulumi destroy` tears it down (no teardown-bootstrap.sh change).
    //
    // CloudFront is an OPTIMIZATION layer, not a security boundary: the gateway
    // stays directly reachable, and JWT/HMAC auth is unchanged on the origin.
    // See docs/data-roles-and-permissions.md.
    // -----------------------------------------------------------------------

    // Managed policies (looked up by name so we don't hardcode AWS's IDs).
    const cachingOptimizedId = aws.cloudfront
      .getCachePolicyOutput({ name: "Managed-CachingOptimized" })
      .apply((p) => p.id!);
    const cachingDisabledId = aws.cloudfront
      .getCachePolicyOutput({ name: "Managed-CachingDisabled" })
      .apply((p) => p.id!);
    // Forwards all viewer headers EXCEPT Host. The two gotchas this resolves:
    //   (a) with caching disabled, Authorization + custom (HMAC signature)
    //       headers are only forwarded if the origin request policy includes
    //       them — this policy forwards all viewer headers;
    //   (b) forwarding the viewer Host header breaks API Gateway HTTP APIs
    //       (the gateway requires its own execute-api hostname) — hence the
    //       ...ExceptHostHeader variant. HMAC signs over the path (preserved),
    //       so signatures remain valid.
    const allViewerExceptHostId = aws.cloudfront
      .getOriginRequestPolicyOutput({ name: "Managed-AllViewerExceptHostHeader" })
      .apply((p) => p.id!);

    // -----------------------------------------------------------------------
    // Viewer-request functions and the own-address map
    // -----------------------------------------------------------------------
    //
    // The sources and the reasoning behind each rule live in edge-functions.ts:
    // the headers the origin trusts, the host rules for apps on their own
    // addresses (STA-95), and the signed-out redirect. The redirect is AN
    // OPTIMIZATION, NOT A SECURITY BOUNDARY; the host rules decide which pages
    // a browser can load on which host, which is what isolates an app's
    // browser storage. CloudFront still authenticates no one.
    //
    // Viewer-request is the only stage available: CloudFront invokes no
    // viewer-response function when the origin answers 400 or above, so a
    // refusal that reaches the origin cannot be softened here, and
    // distribution-wide `customErrorResponses` cannot read the path or
    // `sec-fetch-dest`. The app's own fetch layer recovers a refusal that got
    // through (photos/src/lib/data-client.ts).
    //
    // An own address exists only once the certificate covers `*.<domain>`, so
    // the functions learn the domain only then.
    const attached = ctx.customDomain?.detached ? undefined : ctx.customDomain;
    const ownAddressDomain =
      attached && (attached.mode === "route53" ? attached.wildcard !== false : attached.wildcard)
        ? attached.name
        : "";
    const edgeOpts = { ownAddressDomain };
    // The address map, from the registry (edge-address-map.ts). Installs and
    // address changes rewrite its line in the live functions between
    // platform updates (edge-address-publish.ts); this build starts from the
    // same registry, so it never takes an address back. A stack from before
    // STA-409 held a KeyValueStore here, which this update deletes after the
    // functions drop their association (CLOUD-SETUP-380).
    const ownAddressMap = buildAddressMap(
      ctx.ownAddressRows ?? [],
      ownAddressDomain,
      nowInSeconds(),
    );

    // The default behavior's function. Its name predates the host rules and
    // stays, so an update changes the function in place.
    const signedOutRedirect = new aws.cloudfront.Function("signed-out-redirect", {
      name: `${ctx.stackPrefix}-signed-out-redirect`,
      runtime: "cloudfront-js-2.0",
      comment: "Host rules, the origin's trusted headers, and the signed-out redirect.",
      publish: true,
      code: edgeRouterFunctionCode(ownAddressMap, edgeOpts),
    });

    // The function of the build files and of the public links' pages: an own
    // address serves only its own app's (CLOUD-RUN-079). It reads no cookie, so
    // the behaviors keep their cache.
    const appAssetHost = new aws.cloudfront.Function("app-asset-host", {
      name: `${ctx.stackPrefix}-app-asset-host`,
      runtime: "cloudfront-js-2.0",
      comment: "Serves an own address only its own app's build files and link pages.",
      publish: true,
      code: appAssetHostFunctionCode(ownAddressMap, edgeOpts),
    });

    // The public-share pages' function: they are HTML, so no own address
    // serves them. It also gives a link's preview picture one address.
    const mainAddressOnly = new aws.cloudfront.Function("main-address-only", {
      name: `${ctx.stackPrefix}-main-address-only`,
      runtime: "cloudfront-js-2.0",
      comment:
        "Refuses the public-share pages on every own address, and gives a picture one address.",
      publish: true,
      code: mainAddressOnlyFunctionCode(edgeOpts),
    });

    // Viewer-request shard insertion for common-data file URLs (STA-118), which
    // also refuses every own address. The `common-data/*` behavior is the only one
    // that runs this function.
    const commonDataFilePath = new aws.cloudfront.Function("common-data-file-path", {
      name: `${ctx.stackPrefix}-common-data-file-path`,
      runtime: "cloudfront-js-2.0",
      comment: "Inserts the key's shard into a common data file URL.",
      publish: true,
      code: commonDataFilePathFunctionCode(edgeOpts),
    });
    // Viewer-response headers for common-data file URLs: nosniff, and a
    // sandbox on every type but video and audio, so no stored page or drawing
    // runs script on the main address (STA-424). See
    // common-data-headers-function.ts. Teardown deletes it by name.
    const commonDataHeaders = new aws.cloudfront.Function("common-data-headers", {
      name: `${ctx.stackPrefix}-common-data-headers`,
      runtime: "cloudfront-js-2.0",
      comment: "Keeps a common data file's script from running on the main address.",
      publish: true,
      code: COMMON_DATA_HEADERS_FUNCTION_CODE,
    });

    // Public sites: maps /sites/<appId>/<path> to the site's object in the
    // app assets bucket, and refuses every own address (CLOUD-RUN-078). See
    // site-paths-function.ts and edge-functions.ts.
    const sitePaths = new aws.cloudfront.Function("site-paths", {
      name: `${ctx.stackPrefix}-site-paths`,
      runtime: "cloudfront-js-2.0",
      comment: "Maps a public site's addresses to its files in the app assets bucket.",
      publish: true,
      code: sitePathsFunctionCode(edgeOpts),
    });
    // Public sites: keeps their scripts out of members' apps. See
    // site-headers-function.ts. Teardown deletes both by name.
    const siteHeaders = new aws.cloudfront.Function("site-headers", {
      name: `${ctx.stackPrefix}-site-headers`,
      runtime: "cloudfront-js-2.0",
      comment: "Adds the sandbox header to a public site's responses.",
      publish: true,
      code: SITE_HEADERS_FUNCTION_CODE,
    });

    // API Gateway execute-api origin domain (apiEndpoint minus the scheme).
    const gatewayOriginDomain = api.apiEndpoint.apply((ep) => ep.replace(/^https?:\/\//, ""));
    const gatewayOriginId = "api-gateway";
    const linkPagesOriginId = "public-link-pages";
    const linkPageOriginGroupId = "public-link-pages-or-app";

    // -----------------------------------------------------------------------
    // Part B — common-data file bytes via CloudFront signed URLs
    //
    // A second origin (the files bucket, locked with OAC) plus a `common-data/*`
    // behavior that requires CloudFront-signed requests from a key group. The
    // cloud-data-server Lambda signs URLs with the private key (read from SSM);
    // the read path stops minting S3 presigned URLs for common-data bytes.
    //
    // Trust note (see docs/data-roles-and-permissions.md): this removes
    // the per-app IAM ceiling from the common-data *read* path. Blast radius is
    // capped structurally at `common-data/*` — the distribution has no behavior for
    // apps/* or any other prefix, and OAC opens the bucket only to this
    // distribution. Writes and app-data files are untouched.
    // -----------------------------------------------------------------------

    // RSA key pair for CloudFront URL signing. Generated via the TLS provider so
    // the key material is stable in Pulumi state across updates (regenerating on
    // every `pulumi up` would silently invalidate every already-issued URL).
    const signingKey = new tls.PrivateKey(`${ctx.stackPrefix}-cf-signing-key`, {
      algorithm: "RSA",
      rsaBits: 2048,
    });

    const cfPublicKey = new aws.cloudfront.PublicKey(`${ctx.stackPrefix}-cf-pubkey`, {
      comment: `${ctx.stackPrefix} shared-file signing key`,
      encodedKey: signingKey.publicKeyPem,
    });

    // Key group created able to hold two keys so a future rotation needs no
    // redesign (rotation itself is out of scope — fresh-start philosophy).
    const keyGroup = new aws.cloudfront.KeyGroup(`${ctx.stackPrefix}-cf-keygroup`, {
      comment: `${ctx.stackPrefix} shared-file signers`,
      items: [cfPublicKey.id],
    });

    // (The private key + keyPairId + distribution domain are exported as stack
    // outputs below and written to one SSM SecureString by the installer, under
    // Manager creds — the CDS role that runs this program is read-only on SSM.)

    // Origin Access Control — CloudFront signs its S3 origin requests (SigV4)
    // so the bucket can stay fully private (block-public-access on) and admit
    // only this distribution via the bucket policy below.
    const filesOac = new aws.cloudfront.OriginAccessControl(`${ctx.stackPrefix}-files-oac`, {
      name: `${ctx.stackPrefix}-files-oac`,
      originAccessControlOriginType: "s3",
      signingBehavior: "always",
      signingProtocol: "sigv4",
    });

    // Custom cache policy for common-data bytes: cache by PATH only. The signed-URL
    // query params (Expires/Signature/Key-Pair-Id) are validated by CloudFront
    // and then EXCLUDED from the cache key — otherwise every freshly-signed URL
    // is a distinct key and the edge cache never hits. Objects are
    // content-addressed and immutable, so long TTLs are safe.
    const commonDataFilesCachePolicy = new aws.cloudfront.CachePolicy(
      `${ctx.stackPrefix}-common-data-files-cache`,
      {
        name: `${ctx.stackPrefix}-common-data-files-cache`,
        comment: "Path-keyed caching for content-addressed common data files",
        minTtl: 0,
        defaultTtl: 86400, // 1 day
        maxTtl: 31536000, // 1 year — immutable content-addressed objects
        parametersInCacheKeyAndForwardedToOrigin: {
          enableAcceptEncodingGzip: true,
          enableAcceptEncodingBrotli: true,
          // Two parameters only: a public direct link pins the file's type
          // and names its download with `response-content-type` and
          // `response-content-disposition`, which S3 honours on the signed
          // origin request. Every other common-data URL carries neither, so its
          // cache key stays the path alone. CloudFront strips its own
          // signature parameters before the cache key either way.
          queryStringsConfig: {
            queryStringBehavior: "whitelist",
            queryStrings: {
              items: ["response-content-type", "response-content-disposition"],
            },
          },
          headersConfig: { headerBehavior: "none" },
          cookiesConfig: { cookieBehavior: "none" },
        },
      },
    );

    // Public-share items pages, and the pages that open them: a minute at the
    // edge, keyed by path and query string, so the link token (path) and the cursor (query) both separate
    // entries and a burst of refreshes costs one invocation per page per
    // minute. The minute is also how long a revoked link keeps answering
    // from the edge. No headers or cookies: the route reads neither.
    const publicSharesCachePolicy = new aws.cloudfront.CachePolicy(
      `${ctx.stackPrefix}-public-shares-cache`,
      {
        name: `${ctx.stackPrefix}-public-shares-cache`,
        comment: "One-minute caching for public-share items pages",
        minTtl: 0,
        defaultTtl: 60,
        maxTtl: 60,
        parametersInCacheKeyAndForwardedToOrigin: {
          enableAcceptEncodingGzip: true,
          enableAcceptEncodingBrotli: true,
          queryStringsConfig: { queryStringBehavior: "all" },
          headersConfig: { headerBehavior: "none" },
          cookiesConfig: { cookieBehavior: "none" },
        },
      },
    );

    // Pages refuse to show inside another site's frame (ACCESS-247). Each own
    // address is its own site, so a sibling app's page cannot lay its content
    // over a signed-in app and steer a click. `override: false` keeps an
    // `X-Frame-Options` header the origin sends itself, such as `DENY`. Only
    // the frame header: a policy that also set nosniff or HSTS
    // would change how every app's responses load.
    const frameOptionsPolicy = new aws.cloudfront.ResponseHeadersPolicy(
      `${ctx.stackPrefix}-frame-options`,
      {
        name: `${ctx.stackPrefix}-frame-options`,
        comment: "Pages show only inside frames from their own address",
        securityHeadersConfig: {
          frameOptions: { frameOption: "SAMEORIGIN", override: false },
        },
      },
    );

    const filesOriginId = "common-data-files-s3";
    // Each web app's /_immutable/ and /_static/ build output. The bootstrap
    // stack owns this bucket and its policy, which admits CloudFront on those
    // two prefixes only, so this program creates neither and the role that
    // runs it gains no S3 power. The installer uploads the files under
    // install-infra.
    const appAssetsOriginId = "app-assets-s3";
    const appAssetsBucketDomain = `${appAssetsBucketName(ctx.stackPrefix, ctx.accountId, ctx.region)}.s3.${ctx.region}.amazonaws.com`;

    // CUR and CloudFront's certificates both live only in us-east-1, whatever
    // the deployment region.
    const usEast1Provider = new aws.Provider("us-east-1-provider", { region: "us-east-1" });

    const customDomain = ctx.customDomain;
    let zoneId: string | undefined;
    let certificateArn: pulumi.Input<string> | undefined;
    let customDomainCertificateArn: pulumi.Output<string> | undefined;
    if (customDomain?.mode === "route53") {
      // The domain's zone sits in this account, so the stack owns the whole
      // chain and `pulumi destroy` removes it, except the certificate.
      // CertificateValidation waits for issuance, usually a few minutes, and
      // the distribution waits on it.
      zoneId = customDomain.hostedZoneId;
      const certificate = new aws.acm.Certificate(
        `${ctx.stackPrefix}-custom-domain-cert`,
        {
          domainName: customDomain.name,
          // The wildcard alias, and with it every app's own address (STA-95).
          // ACM asks for one validation record for both names. A certificate
          // made before this names the domain alone, so an update replaces it:
          // the new one is created and attached before the old one leaves,
          // and the installer's cleanup deletes the old one.
          subjectAlternativeNames: [`*.${customDomain.name}`],
          validationMethod: "DNS",
          tags: {
            "starkeep:managed": "true",
            "starkeep:appId": "cloud-data-server",
            "starkeep:stackPrefix": ctx.stackPrefix,
          },
        },
        // Pulumi forgets the certificate on delete, and the installer's
        // cleanup deletes it at the end of the run: Pulumi would delete it
        // right after the swap or the distribution's deletion that releases
        // it, before ACM reports it free.
        { provider: usEast1Provider, retainOnDelete: true },
      );
      customDomainCertificateArn = certificate.arn;
      const option = certificate.domainValidationOptions[0];
      const validationRecord = new aws.route53.Record(
        `${ctx.stackPrefix}-custom-domain-validation`,
        {
          zoneId: customDomain.hostedZoneId,
          name: option.resourceRecordName,
          type: option.resourceRecordType,
          records: [option.resourceRecordValue],
          ttl: 300,
          // A certificate requested earlier for the same name asks for the same
          // record, which may already exist.
          allowOverwrite: true,
        },
      );
      const validation = new aws.acm.CertificateValidation(
        `${ctx.stackPrefix}-custom-domain-validation`,
        {
          certificateArn: certificate.arn,
          validationRecordFqdns: [validationRecord.fqdn],
        },
        { provider: usEast1Provider },
      );
      certificateArn = validation.certificateArn;
    } else if (customDomain?.mode === "external") {
      // Issued already: the installer attaches an external certificate only
      // once ACM reports it issued.
      certificateArn = customDomain.certificateArn;
    }

    const distribution = new aws.cloudfront.Distribution(`${ctx.stackPrefix}-cdn`, {
      enabled: true,
      comment: `${ctx.stackPrefix} platform CDN`,
      // The distribution keeps answering on its cloudfront.net name too.
      // `*.<domain>` once the certificate covers it, for apps' own addresses.
      aliases:
        customDomain && !customDomain.detached
          ? [customDomain.name, ...(ownAddressDomain ? [`*.${ownAddressDomain}`] : [])]
          : [],
      origins: [
        {
          originId: gatewayOriginId,
          domainName: gatewayOriginDomain,
          // Marks every request that came through CloudFront, so the gateway
          // can keep app pages off its execute-api hostname and the consent
          // pages off this distribution. CloudFront replaces a viewer's
          // header of the same name.
          customHeaders: [{ name: ORIGIN_HEADER, value: originSecret }],
          customOriginConfig: {
            httpPort: 80,
            httpsPort: 443,
            originProtocolPolicy: "https-only",
            originSslProtocols: ["TLSv1.2"],
          },
        },
        {
          // The same gateway, at the cloud data server's address for the pages
          // of public links.
          originId: linkPagesOriginId,
          domainName: gatewayOriginDomain,
          originPath: LINK_PAGES_PREFIX,
          customHeaders: [{ name: ORIGIN_HEADER, value: originSecret }],
          customOriginConfig: {
            httpPort: 80,
            httpsPort: 443,
            originProtocolPolicy: "https-only",
            originSslProtocols: ["TLSv1.2"],
          },
        },
        {
          // Part B: the common-data files bucket, locked with OAC.
          originId: filesOriginId,
          domainName: bucket.bucketRegionalDomainName,
          // No s3OriginConfig: the provider sends the empty identity the API
          // wants beside an OAC, and reads it back as no block. Declaring the
          // block made every refresh drop it and every install update the
          // distribution to restore it.
          originAccessControlId: filesOac.id,
        },
        {
          // One OAC signs for both buckets: it names no bucket, and each
          // bucket's own policy decides what CloudFront may read.
          originId: appAssetsOriginId,
          domainName: appAssetsBucketDomain,
          originAccessControlId: filesOac.id,
        },
      ],
      originGroups: [
        {
          // The cloud data server answers a link's page. An app without a
          // stored page gets 404 there, and CloudFront then asks the app
          // itself at the same address. So an older app keeps its page, also
          // while the cloud gets this rule, because a gateway without the route
          // and an older cloud data server answer 404 too. An upgrade that
          // changes stored data answers 503 here, as it does everywhere.
          // Not after 429 or a failure: a busy cloud would then start the app's
          // function as well, whose page needs the cloud data server anyway.
          originId: linkPageOriginGroupId,
          failoverCriteria: { statusCodes: [404] },
          members: [{ originId: linkPagesOriginId }, { originId: gatewayOriginId }],
        },
      ],
      orderedCacheBehaviors: [
        {
          // The platform's reserved prefix for an app's content-hashed build
          // output — immutable, safe for long TTLs, and the *only* prefix
          // cached forever: an app that wants an asset cached names it here
          // by hashing it, not by asking for another behavior. Served from
          // the app assets bucket, so no request reaches Lambda. Public (no
          // auth headers), so CachingOptimized needs no origin request
          // policy.
          pathPattern: "/apps/*/_immutable/*",
          targetOriginId: appAssetsOriginId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: cachingOptimizedId,
          compress: true,
          responseHeadersPolicyId: frameOptionsPolicy.id,
          functionAssociations: [{ eventType: "viewer-request", functionArn: appAssetHost.arn }],
        },
        {
          // The reserved prefix for build output with stable names, such as
          // Flutter's main.dart.js. The objects say `max-age=0,
          // must-revalidate`, so CachingOptimized keeps each one for its
          // one-second minimum and then revalidates against S3 with the
          // object's ETag. A browser's revalidation costs a 304 from the
          // edge and no Lambda.
          pathPattern: "/apps/*/_static/*",
          targetOriginId: appAssetsOriginId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: cachingOptimizedId,
          compress: true,
          responseHeadersPolicyId: frameOptionsPolicy.id,
          functionAssociations: [{ eventType: "viewer-request", functionArn: appAssetHost.arn }],
        },
        {
          // Public sites. Anonymous by design, like the two build-output
          // prefixes, and served from the app assets bucket, so a visitor
          // spends no Lambda and a burst of visitors cannot throttle a
          // member's app. No signed-out redirect: it covers /apps/ only, and
          // a visitor has no account to sign in with. The objects say
          // `max-age=0, must-revalidate`, so a reinstall shows within seconds.
          pathPattern: "/sites/*",
          targetOriginId: appAssetsOriginId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: cachingOptimizedId,
          compress: true,
          functionAssociations: [
            { eventType: "viewer-request", functionArn: sitePaths.arn },
            { eventType: "viewer-response", functionArn: siteHeaders.arn },
          ],
        },
        {
          // Part B: content-addressed common-data file bytes. Served from S3,
          // require CloudFront-signed requests from the key group, path-keyed
          // caching. Viewers ask for common-data/<userId>/<category>/<hash>, and
          // the common-data-file-path function inserts the shard of the key
          // common-data/<userId>/<category>/<shard>/<hash>. `common-data/*` never
          // collides with the gateway routes (which live under /apps/*).
          pathPattern: `${COMMON_DATA_KEY_PREFIX}*`,
          targetOriginId: filesOriginId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: commonDataFilesCachePolicy.id,
          trustedKeyGroups: [keyGroup.id],
          compress: true,
          functionAssociations: [
            { eventType: "viewer-request", functionArn: commonDataFilePath.arn },
            { eventType: "viewer-response", functionArn: commonDataHeaders.arn },
          ],
        },
        {
          // Public-share items pages. Anonymous by design: no trusted key
          // group and no signed-out redirect, which would send a visitor to
          // a sign-in page they have no account for. The function refuses
          // them on every own address, as they are pages, and gives each
          // link's preview picture one address, so the edge keeps one copy.
          pathPattern: "/public-shares/*",
          targetOriginId: gatewayOriginId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: publicSharesCachePolicy.id,
          compress: true,
          responseHeadersPolicyId: frameOptionsPolicy.id,
          functionAssociations: [{ eventType: "viewer-request", functionArn: mainAddressOnly.arn }],
        },
        {
          // The page of a public link, for a visitor or a chat app. Like the
          // items, it reads no cookie and no header, and the edge keeps it for a
          // minute. Its function drops the query and refuses other spellings
          // and OPTIONS. OPTIONS is a cached method because CloudFront turns to
          // the second origin of a group only then.
          pathPattern: LINK_PAGE_PATH_PATTERN,
          targetOriginId: linkPageOriginGroupId,
          viewerProtocolPolicy: "redirect-to-https",
          allowedMethods: ["GET", "HEAD", "OPTIONS"],
          cachedMethods: ["GET", "HEAD", "OPTIONS"],
          cachePolicyId: publicSharesCachePolicy.id,
          compress: true,
          responseHeadersPolicyId: frameOptionsPolicy.id,
          functionAssociations: [{ eventType: "viewer-request", functionArn: appAssetHost.arn }],
        },
      ],
      defaultCacheBehavior: {
        // Everything else: SPA HTML entry points + all API routes. No caching;
        // forward all viewer headers except Host so JWT/HMAC auth passes
        // through and the gateway sees its own hostname.
        targetOriginId: gatewayOriginId,
        viewerProtocolPolicy: "redirect-to-https",
        allowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
        cachedMethods: ["GET", "HEAD"],
        cachePolicyId: cachingDisabledId,
        originRequestPolicyId: allViewerExceptHostId,
        compress: true,
        // Default behavior only. Never on the immutable-asset behaviors,
        // which forward no cookies — the function would see every request as
        // signed out — and must keep their cache. They run app-asset-host.
        responseHeadersPolicyId: frameOptionsPolicy.id,
        functionAssociations: [{ eventType: "viewer-request", functionArn: signedOutRedirect.arn }],
      },
      restrictions: {
        geoRestriction: { restrictionType: "none" },
      },
      viewerCertificate: certificateArn
        ? {
            acmCertificateArn: certificateArn,
            sslSupportMethod: "sni-only",
            minimumProtocolVersion: "TLSv1.2_2021",
          }
        : { cloudfrontDefaultCertificate: true },
      tags: {
        "starkeep:managed": "true",
        "starkeep:appId": "cloud-data-server",
      },
    });

    if (customDomain && !customDomain.detached && zoneId) {
      // An alias record, which also works at a zone apex where a CNAME cannot.
      // A only: the distribution has IPv6 off, so an AAAA alias would answer
      // with addresses that serve nothing. allowOverwrite stays unset, so a
      // record the operator already has at the name fails the install rather
      // than being replaced; the installer's preflight names it first.
      new aws.route53.Record(`${ctx.stackPrefix}-custom-domain-a`, {
        zoneId,
        name: customDomain.name,
        type: "A",
        aliases: [
          {
            name: distribution.domainName,
            zoneId: distribution.hostedZoneId,
            evaluateTargetHealth: false,
          },
        ],
      });
      // The wildcard name, which apps' own addresses resolve through
      // (CLOUD-SETUP-095, CLOUD-SETUP-175). The same preflight covers it. A
      // record someone else made there keeps it out (CLOUD-SETUP-177).
      if (ownAddressDomain) {
        new aws.route53.Record(`${ctx.stackPrefix}-custom-domain-wildcard-a`, {
          zoneId,
          name: `*.${customDomain.name}`,
          type: "A",
          aliases: [
            {
              name: distribution.domainName,
              zoneId: distribution.hostedZoneId,
              evaluateTargetHealth: false,
            },
          ],
        });
      }
    }

    // The canonical host: the custom domain once it is attached and DNS sends
    // it here. Route53 mode writes its own alias records above.
    const canonicalHost: pulumi.Output<string> =
      customDomain &&
      !customDomain.detached &&
      (customDomain.mode === "route53" || customDomain.canonical)
        ? pulumi.output(customDomain.name)
        : distribution.domainName;
    const publicBaseUrl = pulumi.interpolate`https://${canonicalHost}`;

    // CloudFront signing config → written to one SSM SecureString by the
    // installer (under Manager creds) AFTER this stack comes up, not here: the
    // CDS role that runs this program is read-only on SSM by design. The three
    // pieces the Lambda needs are exported as stack outputs below —
    // cloudfrontKeyPairId, cloudfrontSigningDomain, and the (secret)
    // cloudfrontSigningPrivateKey. The Lambda still reads the finished
    // SecureString at `cloudfrontSigningParamName`; the leading underscore in
    // that name keeps it out of the real-appId keyspace so it can never collide
    // with a per-app HMAC secret at `app-creds/<appId>`. Only the CDS Lambda
    // role has app-creds read, so app code can never obtain the signing key.

    // Files bucket policy — the single policy document for the files bucket,
    // combining the redundant cross-app Deny (resource-side gate mirroring the
    // per-app IAM prefix isolation) with the CloudFront OAC Allow that admits
    // the distribution to read common-data/* objects. S3 permits only one policy per
    // bucket, so both statements live here. Created after the distribution
    // because the Allow's SourceArn condition references the distribution ARN.
    const filesBucketPolicy = new aws.s3.BucketPolicy(`${ctx.stackPrefix}-files-policy`, {
      bucket: bucket.id,
      policy: pulumi.jsonStringify({
        Version: "2012-10-17",
        Statement: [
          {
            // Deny object-level access under apps/* whose key does not live
            // under apps/<principal's starkeep:appId>/*. The IAM permissions
            // boundary already enforces this on the principal side; the
            // bucket policy is a redundant second gate on the resource side.
            //
            // The ArnNotLike condition on aws:ResourceArn expands the
            // ${aws:PrincipalTag/starkeep:appId} policy variable at
            // evaluation time and compares against the requested resource
            // ARN, so the same statement covers GetObject, PutObject,
            // DeleteObject, etc.
            //
            // cloud-data-server, when brokering on behalf of an app, uses
            // the assumed app role's credentials (which carry the matching
            // tag), so brokering naturally satisfies the condition.
            // Untagged principals get an empty expansion and are denied —
            // which is intentional for the apps/* keyspace. CloudFront's OAC
            // principal only ever reads common-data/* (below), never apps/*, so
            // this Deny does not interfere with it.
            Sid: "DenyCrossAppPrefixAccess",
            Effect: "Deny",
            Principal: "*",
            Action: "s3:*",
            Resource: pulumi.interpolate`${bucket.arn}/apps/*`,
            Condition: {
              ArnNotLike: {
                "aws:ResourceArn": pulumi.interpolate`${bucket.arn}/apps/\${aws:PrincipalTag/starkeep:appId}/*`,
              },
            },
          },
          {
            // Part B: admit this distribution (and only this one, via the
            // SourceArn condition) to read common-data/* object bytes through OAC.
            // Scoped to common-data/* so the distribution can never read apps/*
            // (private app data) even if a behavior were mis-added.
            Sid: "AllowCloudFrontSharedRead",
            Effect: "Allow",
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: "s3:GetObject",
            Resource: pulumi.interpolate`${bucket.arn}/${COMMON_DATA_KEY_PREFIX}*`,
            Condition: {
              StringEquals: {
                "AWS:SourceArn": distribution.arn,
              },
            },
          },
          {
            // Part C: admit the S3 inventory service to write this bucket's own
            // daily report back into it, under the reserved prefix only.
            //
            // Without this statement the inventory *configuration* still
            // creates and reports healthy, and no report is ever delivered —
            // the failure mode this whole backstop exists to avoid, arriving
            // one level up. Nothing surfaces it: S3 does not retry into a
            // console error, so availability would simply have no backstop
            // while appearing to have one.
            //
            // The conditions are what keep this from being "any bucket's
            // inventory may write here": SourceArn pins it to reports about
            // this bucket, SourceAccount to this account.
            Sid: "AllowInventoryDelivery",
            Effect: "Allow",
            Principal: { Service: "s3.amazonaws.com" },
            Action: "s3:PutObject",
            Resource: pulumi.interpolate`${bucket.arn}/${INVENTORY_PREFIX}*`,
            Condition: {
              StringEquals: {
                "aws:SourceArn": bucket.arn,
                "aws:SourceAccount": ctx.accountId,
              },
            },
          },
        ],
      }),
    });

    // -----------------------------------------------------------------------
    // Availability backstop — daily S3 Inventory
    // -----------------------------------------------------------------------
    //
    // Event delivery is at-least-once, not exactly-once, and the handler
    // deliberately swallows a malformed notification rather than letting S3
    // redeliver a batch forever. Both are right, and both mean something can be
    // lost — so without this a record can stay wrong indefinitely, and the
    // wrongness is invisible until somebody tries to read it.
    //
    // Inventory rather than a HeadObject sweep: at roughly $0.0025 per million
    // objects listed it is nearly free, where probing a 300k-object library
    // daily is 300k requests. That cost difference is the reason availability
    // is a maintained fact at all.
    //
    // Written back into the same bucket under a reserved prefix. A second
    // bucket would need its own policy, lifecycle and teardown for data that is
    // regenerated daily and worthless the moment it is read.
    //
    // Created after the bucket policy (and ordered on it explicitly): the
    // policy's AllowInventoryDelivery statement is what makes delivery
    // possible, and Pulumi would otherwise schedule the two in parallel.
    new aws.s3.Inventory(
      `${ctx.stackPrefix}-files-inventory`,
      {
        bucket: bucket.id,
        name: "availability",
        includedObjectVersions: "Current",
        schedule: { frequency: "Daily" },
        // Only common-data blobs. App-syncable files are not subject to archiving,
        // so listing them would be paying to enumerate rows nothing reads.
        filter: { prefix: COMMON_DATA_KEY_PREFIX },
        optionalFields: [
          "StorageClass",
          // The field that distinguishes a cheap-but-readable I-T object from
          // one that has sunk into an asynchronous archive tier. Without it the
          // reconcile would read storage class alone and call the second one
          // readable. `stat()` tells the two apart in the same way.
          "IntelligentTieringAccessTier",
          "Size",
        ],
        destination: {
          bucket: {
            bucketArn: bucket.arn,
            format: "CSV",
            prefix: INVENTORY_PREFIX,
            accountId: ctx.accountId,
          },
        },
      },
      { dependsOn: [filesBucketPolicy] },
    );

    // -----------------------------------------------------------------------
    // Billing bucket + CUR report definition
    //
    // CUR is a global service (us-east-1 only), so it takes the us-east-1
    // provider declared with the distribution above.
    //
    // The report exists only while the deployment's switch is on (STA-148).
    // With the switch off, the bucket and its policy stay declared, unchanged,
    // while they hold earlier report files (keepBillingBucket), so Pulumi
    // deletes only the report definition and the files stay.
    // -----------------------------------------------------------------------

    let billingBucket: aws.s3.BucketV2 | undefined;
    if (ctx.costReport || ctx.keepBillingBucket) {
      billingBucket = new aws.s3.BucketV2(`${ctx.stackPrefix}-billing`, {
        bucket: `${ctx.stackPrefix}-billing-${ctx.accountId}-${ctx.region}`,
        // AWS's billing service writes a test object when the report below is
        // created, so a bucket that served a report is never empty. An
        // ephemeral stack's uninstall
        // empties it on destroy; a real one keeps the guard, as the files
        // bucket does.
        forceDestroy: ctx.ephemeral,
        tags: { "starkeep:managed": "true", "starkeep:appId": "cloud-data-server" },
      });

      const curSourceArn = `arn:aws:cur:us-east-1:${ctx.accountId}:definition/*`;
      const billingBucketPolicy = new aws.s3.BucketPolicy(`${ctx.stackPrefix}-billing-policy`, {
        bucket: billingBucket.id,
        policy: pulumi.jsonStringify({
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "AllowCurServiceCheck",
              Effect: "Allow",
              Principal: { Service: "billingreports.amazonaws.com" },
              Action: ["s3:GetBucketAcl", "s3:GetBucketPolicy"],
              Resource: billingBucket.arn,
              Condition: {
                StringEquals: {
                  "aws:SourceArn": curSourceArn,
                  "aws:SourceAccount": ctx.accountId,
                },
              },
            },
            {
              Sid: "AllowCurDelivery",
              Effect: "Allow",
              Principal: { Service: "billingreports.amazonaws.com" },
              Action: "s3:PutObject",
              Resource: pulumi.interpolate`${billingBucket.arn}/*`,
              Condition: {
                StringEquals: {
                  "aws:SourceArn": curSourceArn,
                  "aws:SourceAccount": ctx.accountId,
                },
              },
            },
          ],
        }),
      });

      if (ctx.costReport) {
        const reportName = `${ctx.stackPrefix}-billing`;
        new aws.cur.ReportDefinition(
          reportName,
          {
            reportName,
            timeUnit: "DAILY",
            format: "textORcsv",
            compression: "GZIP",
            additionalSchemaElements: [],
            s3Bucket: billingBucket.bucket,
            s3Prefix: "reports",
            s3Region: ctx.region,
            refreshClosedReports: true,
            reportVersioning: "OVERWRITE_REPORT",
          },
          { provider: usEast1Provider, dependsOn: [billingBucket, billingBucketPolicy] },
        );
      }
    }

    // -----------------------------------------------------------------------
    // Stack outputs — matches what per-app installs read to attach their
    // own routes to this gateway.
    // -----------------------------------------------------------------------
    return {
      auroraHostname,
      bucketName: bucket.bucket,
      // Absent when the deployment declares no billing bucket.
      ...(billingBucket ? { billingBucketName: billingBucket.bucket } : {}),
      apiGatewayId: api.id,
      apiGatewayExecutionArn: api.executionArn,
      // $default stage is served at the API root — do not append the stage name.
      apiGatewayUrl: pulumi
        .all([api.apiEndpoint, stage.name])
        .apply(([endpoint, name]) => (name === "$default" ? endpoint : `${endpoint}/${name}`)),
      // Browser-facing base URL — the custom domain when one is attached, the
      // CloudFront distribution domain otherwise. Everything
      // downstream (runtime-config → SPA data-client / cloud-config / admin-web)
      // derives its origin from this. Server-to-server calls keep using
      // apiGatewayUrl directly.
      publicBaseUrl,
      // CloudFront URL-signing material (Part B). The installer bundles these
      // into the `cloudfrontSigningParamName` SecureString post-Pulumi under
      // Manager creds (the CDS role is read-only on SSM). keyPairId and domain
      // are plain resource outputs; privateKey is a secret output (already
      // sensitive via the tls provider, so it stays encrypted in stack state
      // and is only decrypted into the installer process to write the param).
      cloudfrontKeyPairId: cfPublicKey.id,
      cloudfrontSigningDomain: canonicalHost,
      // The distribution's own name, which keeps answering beside a custom
      // domain and which an external-mode domain's CNAME points at.
      cloudfrontDomain: distribution.domainName,
      // The Route53-mode certificate, which the installer's cleanup must keep.
      customDomainCertificateArn,
      // The distribution whose two functions carry the address map, which
      // app installs rewrite and wait on, and the domain whose subdomains are
      // own addresses ("" for none).
      distributionId: distribution.id,
      ownAddressDomain,
      cloudfrontSigningPrivateKey: signingKey.privateKeyPem,
      authorizerId: authorizer.id,
      // Per-app installs read this to attach `auth: "session"` routes. See
      // ComputeContext.sessionAuthorizerId.
      sessionAuthorizerId: sessionAuthorizer.id,
      // Per-app installs put this on the routes an app answers before sign-in.
      originAuthorizerId: originAuthorizer.id,
      // Per-app installs put this on `auth: "delegated"` routes.
      delegatedAuthorizerId: delegatedAuthorizer.id,
      // The installer writes this into the `delegationSigningParamName`
      // SecureString post-Pulumi, as with the CloudFront key. A secret output.
      delegationSigningPrivateKey: delegationKey.privateKeyPem,
      functionArn: fn.arn,
      region: ctx.region,
    };
  };
}
