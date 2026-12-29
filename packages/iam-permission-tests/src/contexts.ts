/**
 * Registry of named IAM-evaluation contexts.
 *
 * A "context" is everything iam-simulate needs to evaluate a captured AWS
 * call: the principal, the identity policies attached to it, and the
 * permissions boundary. Each named context describes one role-at-a-moment
 * — e.g. the cloud-data-server app role during a Pulumi install vs. the
 * same role at runtime (different inline policies attached).
 *
 * Contexts pull their policies from the same builders the admin-installer
 * uses at runtime (relative imports, not duplicated copies), so a policy
 * change automatically updates the simulator's view of "what's attached
 * right now".
 *
 * To add a context:
 *   1. Add a CONTEXTS entry below with its identity policies + boundary.
 *   2. Capture a trace by running under that context (or hand-list calls).
 *   3. Invoke the CLI with --context=<your-name> <trace-files>.
 */

import {
  buildTempDomainAddressesPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempInstallDdlPolicy,
  buildTempInstallInfraPolicy,
  buildTempMoveObjectsPolicy,
  MOVE_OBJECTS_SESSION,
  buildRuntimePolicy,
  CONNECT_ADDRESS_TAG,
  USER_DATA_OWNER_APP_ID,
} from "../../admin-installer/src/temp-policies";
import { buildBrokerPowerPolicy } from "../../admin-installer/src/iam";
import type { MoveObjectsWork } from "../../admin-installer/src/temp-policies";
import {
  BOOTSTRAP_VERSION,
  type BootstrapVersion,
} from "../../aws-bootstrap/src/bootstrap/bootstrap-version";
import { adminAppPolicyStatements } from "../../aws-bootstrap/src/bootstrap/admin-app-policy";
import { adminBackupsPolicyStatements } from "../../aws-bootstrap/src/bootstrap/admin-backups-policy";
import { backupRolePolicyStatements } from "../../aws-bootstrap/src/bootstrap/backup-role-policy";
import { foundationalPermissionsBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/foundational-permissions-boundary";
import { installDdlBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/install-ddl-boundary";
import { installInfraBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/install-infra-boundary";
import { managerPolicyStatements } from "../../aws-bootstrap/src/bootstrap/manager-policy";
import { appPermissionsBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/permissions-boundary";
import { userDataOwnerPermissionsBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/user-data-owner-permissions-boundary";

/** The user a modelled runtime session acts for. */
const SESSION_USER = "test-user";

export interface ContextInput {
  stackPrefix: string;
  accountId: string;
  region: string;
  /** Per-app contexts (install-ddl, install-infra, runtime-app) need an appId. */
  appId?: string;
  /** The bootstrap template's version, for the per-user boundaries. Defaults to the newest. */
  bootstrapVersion?: BootstrapVersion;
}

export interface PolicyDoc {
  name: string;
  policy: unknown;
}

export interface IamContext {
  /** What iam-simulate sees as the calling principal (an assumed-role session ARN). */
  principalArn: string;
  /**
   * IAM role name part of `principalArn` (the segment after `assumed-role/`
   * and before the next `/`). Used to filter captured calls by role at trace
   * replay time — captured-call ARNs have real session names that won't
   * match `principalArn` literally.
   */
  principalRoleName: string;
  identityPolicies: PolicyDoc[];
  permissionBoundaryPolicies: PolicyDoc[];
  /** Context variables (aws:PrincipalTag/*, etc.) the principal carries at evaluation time. */
  contextVariables: Record<string, string | string[]>;
}

/**
 * Models a single AWS call that a context is *expected* to make at install
 * (or runtime) time, with concrete action + resource ARN. Expected calls are
 * the source-of-truth for "deployments will work" — captured traces only
 * confirm the model against what really happened.
 */
export interface ExpectedCall {
  action: string;
  /** Concrete resource ARN, or `*` for list-level actions. */
  resource: string;
  /** Optional per-call context variables (iam:PassedToService etc.). */
  contextVariables?: Record<string, string | string[]>;
  /** Human-readable note shown next to the call in output. */
  why: string;
}

interface ContextBuilder {
  /** One-line description shown by `--list-contexts`. */
  description: string;
  build(input: ContextInput): IamContext;
  /**
   * The set of AWS calls this context is expected to make. Modeled
   * declaratively so the simulator can verify policy ∩ boundary covers them
   * *before* the deploy ever runs — captured traces are confirmation, not
   * input. May be empty for contexts still being modeled.
   */
  expectedCalls(input: ContextInput): ExpectedCall[];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The bucket-setting reads Pulumi's BucketV2 makes on create and on every refresh. */
const BUCKET_SETTING_READS = [
  "s3:GetBucketAcl",
  "s3:GetBucketCORS",
  "s3:GetBucketLocation",
  "s3:GetBucketLogging",
  "s3:GetBucketNotification",
  "s3:GetBucketObjectLockConfiguration",
  "s3:GetBucketOwnershipControls",
  "s3:GetBucketPolicy",
  "s3:GetBucketPublicAccessBlock",
  "s3:GetBucketRequestPayment",
  "s3:GetBucketTagging",
  "s3:GetBucketVersioning",
  "s3:GetBucketWebsite",
  "s3:GetAccelerateConfiguration",
  "s3:GetEncryptionConfiguration",
  "s3:GetLifecycleConfiguration",
  "s3:GetReplicationConfiguration",
];

/** The custom domains the custom-domain install context's temp policy names. */
export const CUSTOM_DOMAIN = "aaron.starkeep.app";
export const PREVIOUS_CUSTOM_DOMAIN = "old.example.com";

/** The cloud-data-server role during an install whose temp policy names `customDomains`. */
function installCloudDataServerContext(
  { stackPrefix, accountId, region }: ContextInput,
  customDomains: string[],
): IamContext {
  const roleName = `${stackPrefix}-app-cloud-data-server-role`;
  const tempInstall: PolicyDoc = {
    name: "temp-install-cloud-data-server",
    policy: JSON.parse(
      buildTempInstallCloudDataServerPolicy(stackPrefix, accountId, region, customDomains),
    ),
  };
  return {
    principalArn: assumedRoleArn(accountId, roleName, "install"),
    principalRoleName: roleName,
    identityPolicies: [brokerPowerPolicy(stackPrefix, accountId), tempInstall],
    permissionBoundaryPolicies: [foundationalBoundary(stackPrefix)],
    contextVariables: {
      "aws:PrincipalTag/starkeep:appId": "cloud-data-server",
    },
  };
}

/**
 * The AWS Backup calls the sign-in makes (STA-309, `backups.ts`). The
 * simulator cannot evaluate `backup:TagResource` (several resource types), so
 * `policies.test.ts` in aws-bootstrap pins the tagging statements instead.
 */
function backupCalls({ stackPrefix, accountId, region }: ContextInput): ExpectedCall[] {
  const arn = `arn:aws:backup:${region}:${accountId}`;
  const vault = `${arn}:backup-vault:${stackPrefix}-backups`;
  const plan = `${arn}:backup-plan:11111111-2222-3333-4444-555555555555`;
  const ownPlan = { "aws:ResourceTag/StackPrefix": stackPrefix };
  return [
    ...[
      "backup:CreateBackupVault",
      "backup:StartBackupJob",
      "backup:ListRecoveryPointsByBackupVault",
    ].map((action) => ({
      action,
      resource: vault,
      why: "ensureBackups creates the vault; a backup on demand and the list use it.",
    })),
    {
      action: "backup-storage:MountCapsule",
      resource: "*",
      why: "CreateBackupVault mounts the vault's storage.",
    },
    ...["kms:CreateGrant", "kms:GenerateDataKey", "kms:Decrypt", "kms:DescribeKey"].map(
      (action) => ({
        action,
        resource: "*",
        contextVariables: { "kms:ViaService": `backup.${region}.amazonaws.com` },
        why: "CreateBackupVault sets up the vault's key through AWS Backup (probe 14).",
      }),
    ),
    {
      action: "backup:CreateBackupPlan",
      resource: "*",
      contextVariables: { "aws:RequestTag/StackPrefix": stackPrefix },
      why: "ensureBackups creates the plan with the default schedule, tagged with the prefix.",
    },
    ...[
      "backup:GetBackupPlan",
      "backup:UpdateBackupPlan",
      "backup:ListBackupSelections",
      "backup:CreateBackupSelection",
      "backup:DeleteBackupSelection",
    ].map((action) => ({
      action,
      resource: plan,
      contextVariables: ownPlan,
      why: "`cloud backup set`, `off` and `on` change the deployment's own plan.",
    })),
    {
      action: "backup:ListTags",
      resource: plan,
      contextVariables: ownPlan,
      why: "The status reads the plan's off mark, which tells the operator's off from a half-made setup.",
    },
    {
      action: "iam:PassRole",
      resource: `arn:aws:iam::${accountId}:role/${stackPrefix}-backup-role`,
      contextVariables: { "iam:PassedToService": "backup.amazonaws.com" },
      why: "A backup on demand and the plan's selection pass the backup role.",
    },
    ...["backup:DescribeRecoveryPoint", "backup:ListTags"].map((action) => ({
      action,
      resource: `${arn}:recovery-point:abcd`,
      why: "The list reads each backup's expiry and kind.",
    })),
    ...[
      "backup:ListBackupPlans",
      "backup:ListBackupJobs",
      "backup:DescribeBackupJob",
      "backup:DescribeRegionSettings",
    ].map((action) => ({
      action,
      resource: "*",
      why: "The status finds the plan, the running and the last job, and the region's opt-in.",
    })),
  ];
}

function assumedRoleArn(accountId: string, roleName: string, session = "test"): string {
  return `arn:aws:sts::${accountId}:assumed-role/${roleName}/${session}`;
}

/** The broker-power policy the installer attaches to the CDS role, built by the installer. */
function brokerPowerPolicy(stackPrefix: string, accountId: string): PolicyDoc {
  return {
    name: "broker-power",
    policy: JSON.parse(buildBrokerPowerPolicy(stackPrefix, accountId)) as PolicyDoc["policy"],
  };
}

function foundationalBoundary(stackPrefix: string): PolicyDoc {
  return {
    name: "foundational-boundary",
    policy: {
      Version: "2012-10-17",
      Statement: foundationalPermissionsBoundaryStatements(stackPrefix),
    },
  };
}

function userDataOwnerBoundary(
  stackPrefix: string,
  version: BootstrapVersion = BOOTSTRAP_VERSION.commonDataOnly,
): PolicyDoc {
  return {
    name: "user-data-owner-boundary",
    policy: {
      Version: "2012-10-17",
      Statement: userDataOwnerPermissionsBoundaryStatements(stackPrefix, version),
    },
  };
}

function installInfraBoundary(stackPrefix: string): PolicyDoc {
  return {
    name: "install-infra-boundary",
    policy: {
      Version: "2012-10-17",
      Statement: installInfraBoundaryStatements(stackPrefix),
    },
  };
}

/**
 * Resolve CloudFormation `{Sub: 's'}` (and other CfnValue shapes) into the
 * plain strings iam-simulate expects. Policies authored for CloudFormation
 * (manager-policy.ts, etc.) wrap every Resource/Condition value in `Sub`,
 * but at TS build time those strings have already been interpolated — there
 * are no `${AWS::AccountId}`-style markers left. So unwrapping is sufficient.
 *
 * Throws on `Ref`/`GetAtt` because those would need real CFN resolution
 * and no current contexts use them.
 */
function resolveCfnValues<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(resolveCfnValues) as unknown as T;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.Sub === "string" && Object.keys(obj).length === 1) {
      return obj.Sub as unknown as T;
    }
    if ("Ref" in obj || "GetAtt" in obj) {
      throw new Error(
        `iam-simulate cannot resolve CFN intrinsic ${JSON.stringify(obj)}; ` +
          "extend resolveCfnValues if a context needs this.",
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = resolveCfnValues(v);
    return out as unknown as T;
  }
  return value;
}

function adminAppPolicy(stackPrefix: string, accountId: string, region: string): PolicyDoc {
  // adminAppPolicyStatements is the one bootstrap policy still authored for
  // CloudFormation to interpolate at deploy time: it uses `${AWS::Region}` in
  // the kms:ViaService condition and `{ GetAtt: "UserPool.Arn" }` for the
  // cognito statements. Neither survives `resolveCfnValues` on its own, so we
  // pre-substitute both: wildcard for the user pool ARN (cognito statements
  // aren't on the rotation hot path), and the concrete region for the kms
  // condition (load-bearing — the simulator must see the resolved value to
  // match the captured/expected call's kms:ViaService context).
  const userPoolArn = `arn:aws:cognito-idp:*:${accountId}:userpool/*`;
  const substituted = JSON.parse(
    JSON.stringify(adminAppPolicyStatements(stackPrefix), (_k, v) => {
      if (
        v &&
        typeof v === "object" &&
        "GetAtt" in (v as object) &&
        (v as { GetAtt: unknown }).GetAtt === "UserPool.Arn"
      ) {
        return userPoolArn;
      }
      return v;
    }),
  );
  const fillPseudoParams = (v: unknown): unknown => {
    if (typeof v === "string") {
      return v.replaceAll("${AWS::Region}", region).replaceAll("${AWS::AccountId}", accountId);
    }
    if (Array.isArray(v)) return v.map(fillPseudoParams);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
        out[k] = fillPseudoParams(vv);
      }
      return out;
    }
    return v;
  };
  return {
    name: "admin-app-inline",
    policy: {
      Version: "2012-10-17",
      Statement: fillPseudoParams(resolveCfnValues(substituted)) as unknown[],
    },
  };
}

function managerPolicy(stackPrefix: string): PolicyDoc {
  return {
    name: "manager-inline",
    policy: {
      Version: "2012-10-17",
      Statement: resolveCfnValues(managerPolicyStatements(stackPrefix)),
    },
  };
}

function appPermissionsBoundary(
  stackPrefix: string,
  version: BootstrapVersion = BOOTSTRAP_VERSION.commonDataOnly,
): PolicyDoc {
  return {
    name: "app-permissions-boundary",
    policy: {
      Version: "2012-10-17",
      Statement: appPermissionsBoundaryStatements(stackPrefix, version),
    },
  };
}

function installDdlBoundary(stackPrefix: string): PolicyDoc {
  return {
    name: "install-ddl-boundary",
    policy: {
      Version: "2012-10-17",
      Statement: installDdlBoundaryStatements(stackPrefix),
    },
  };
}

/**
 * The cloud data server's role in a session that Manager opened for the move
 * to the common data layout, with that operation's temporary policy.
 */
function moveObjectsContext(work: MoveObjectsWork): ContextBuilder {
  return {
    description: `cloud-data-server app role during the object ${work} (STA-295) — broker-power + temp-move-objects-cloud-data-server, foundational boundary.`,
    build({ stackPrefix, accountId, region }) {
      const roleName = `${stackPrefix}-app-cloud-data-server-role`;
      const session = `${MOVE_OBJECTS_SESSION}-1797014052000`;
      return {
        principalArn: assumedRoleArn(accountId, roleName, session),
        principalRoleName: roleName,
        identityPolicies: [
          brokerPowerPolicy(stackPrefix, accountId),
          {
            name: "temp-move-objects-cloud-data-server",
            policy: JSON.parse(
              buildTempMoveObjectsPolicy(`${stackPrefix}-files-${accountId}-${region}`, work),
            ),
          },
        ],
        permissionBoundaryPolicies: [foundationalBoundary(stackPrefix)],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": "cloud-data-server",
          "aws:userid": `AROAEXAMPLE:${session}`,
        },
      };
    },
    expectedCalls({ stackPrefix, accountId, region }): ExpectedCall[] {
      const bucket = `arn:aws:s3:::${stackPrefix}-files-${accountId}-${region}`;
      const old = `${bucket}/shared/user-a/image/ab/abc`;
      const moved = `${bucket}/common-data/user-a/image/ab/abc`;
      const list = (prefix: string, why: string): ExpectedCall => ({
        action: "s3:ListBucket",
        resource: bucket,
        contextVariables: { "s3:prefix": prefix },
        why,
      });
      const survey: ExpectedCall[] = [
        list("shared/", "Lists the old files with their sizes and storage classes."),
        {
          action: "s3:GetObject",
          resource: old,
          why: "HeadObject reads a file's archive status; CopyObject reads the file.",
        },
      ];
      if (work === "survey") {
        return [
          ...survey,
          {
            action: "s3:GetIntelligentTieringConfiguration",
            resource: bucket,
            why: "Only a bucket with an archive configuration can hold archived tiers.",
          },
        ];
      }
      return [
        ...survey,
        list("common-data/", "Finds the files that already have their copy."),
        {
          action: "s3:ListBucketMultipartUploads",
          resource: bucket,
          why: "Finds the uploads in progress under the old prefix.",
        },
        {
          action: "s3:AbortMultipartUpload",
          resource: old,
          why: "Ends an upload in progress, which the device starts again.",
        },
        {
          action: "s3:GetObjectTagging",
          resource: old,
          why: "CopyObject carries the tags that the archive rule reads.",
        },
        ...["s3:PutObject", "s3:PutObjectTagging"].map((action) => ({
          action,
          resource: moved,
          why: "CopyObject writes the copy with its tags.",
        })),
        ...(work === "cleanup"
          ? [
              {
                action: "s3:DeleteObject",
                resource: old,
                why: "Deletes the original once its copy exists.",
              },
            ]
          : []),
      ];
    },
  };
}

function requireAppId(name: string, appId: string | undefined): string {
  if (!appId) {
    throw new Error(`context '${name}' requires APP_ID (or appId in ContextInput).`);
  }
  return appId;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const CONTEXTS: Record<string, ContextBuilder> = {
  "move-objects-survey": moveObjectsContext("survey"),
  "move-objects-move": moveObjectsContext("move"),
  "move-objects-cleanup": moveObjectsContext("cleanup"),

  "domain-addresses": {
    description:
      "cloud-data-server app role while the installer sets up the consent and sign-in pages' addresses " +
      "(STA-300) — broker-power + temp-domain-addresses, foundational boundary.",
    build({ stackPrefix, accountId, region }) {
      const roleName = `${stackPrefix}-app-cloud-data-server-role`;
      return {
        principalArn: assumedRoleArn(accountId, roleName),
        principalRoleName: roleName,
        identityPolicies: [
          brokerPowerPolicy(stackPrefix, accountId),
          {
            name: "temp-domain-addresses",
            policy: JSON.parse(
              buildTempDomainAddressesPolicy(
                stackPrefix,
                accountId,
                region,
                [`connect.${CUSTOM_DOMAIN}`, `connect.${PREVIOUS_CUSTOM_DOMAIN}`],
                `${region}_pool`,
              ),
            ),
          },
        ],
        permissionBoundaryPolicies: [foundationalBoundary(stackPrefix)],
        contextVariables: { "aws:PrincipalTag/starkeep:appId": "cloud-data-server" },
      };
    },
    // The simulator knows no resource type for `/apis`, nor for a POST on
    // `/apimappings`, so those calls are left to the live domain suite.
    expectedCalls({ stackPrefix, accountId, region }): ExpectedCall[] {
      const certificate = `arn:aws:acm:${region}:${accountId}:certificate/0000-cert`;
      const names = `arn:aws:apigateway:${region}::/domainnames`;
      const broker = `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-api`;
      const ownTags = {
        "aws:ResourceTag/starkeep:stackPrefix": stackPrefix,
        "aws:ResourceTag/starkeep:appId": CONNECT_ADDRESS_TAG,
      };
      return [
        ...["acm:ListCertificates", "acm:RequestCertificate", "route53:ListHostedZones"].map(
          (action) => ({ action, resource: "*", why: "Finds or requests what the address needs." }),
        ),
        {
          action: "acm:DescribeCertificate",
          resource: certificate,
          why: "Waits for ACM to issue the certificate.",
        },
        {
          action: "acm:DeleteCertificate",
          resource: certificate,
          contextVariables: ownTags,
          why: "Deletes the certificate of an address that nobody wants any more.",
        },
        { action: "apigateway:GET", resource: names, why: "Finds the names of this address." },
        { action: "apigateway:POST", resource: names, why: "Creates connect.<domain>." },
        ...[CUSTOM_DOMAIN, PREVIOUS_CUSTOM_DOMAIN].map((domain) => ({
          action: "apigateway:PUT",
          resource:
            `arn:aws:apigateway:${region}::/tags/` +
            encodeURIComponent(`${names}/connect.${domain}`),
          why: "Tags connect.<domain> when it is created.",
        })),
        ...[CUSTOM_DOMAIN, PREVIOUS_CUSTOM_DOMAIN].flatMap((domain): ExpectedCall[] => [
          {
            action: "apigateway:DELETE",
            resource: `${names}/connect.${domain}`,
            why: "Deletes the name, at a removal or a change of the domain.",
          },
          {
            action: "apigateway:DELETE",
            resource: `${names}/connect.${domain}/apimappings/abc123`,
            why: "Deletes the name's mapping first.",
          },
          {
            action: "route53:ChangeResourceRecordSets",
            resource: "arn:aws:route53:::hostedzone/ZONE1",
            contextVariables: {
              "route53:ChangeResourceRecordSetsNormalizedRecordNames": [`connect.${domain}`],
              "route53:ChangeResourceRecordSetsRecordTypes": ["A"],
            },
            why: "Writes or deletes the record of connect.<domain>.",
          },
        ]),
        ...["lambda:AddPermission", "lambda:RemovePermission"].map((action) => ({
          action,
          resource: broker,
          why: "Lets the address's API call the broker.",
        })),
        {
          action: "cognito-idp:DescribeUserPoolDomain",
          resource: "*",
          why: "Finds auth.<domain>, its pool and its certificate.",
        },
        ...["cognito-idp:CreateUserPoolDomain", "cognito-idp:DeleteUserPoolDomain"].map(
          (action) => ({
            action,
            resource: `arn:aws:cognito-idp:${region}:${accountId}:userpool/${region}_pool`,
            why: "Creates and deletes auth.<domain>.",
          }),
        ),
        {
          action: "cloudfront:UpdateDistribution",
          resource: `arn:aws:cloudfront::${accountId}:distribution/E1`,
          contextVariables: { "aws:ViaAWSService": "true" },
          why: "AWS asks for it when it creates auth.<domain>, and calls it itself.",
        },
        {
          action: "acm:DeleteCertificate",
          resource: certificate,
          contextVariables: { ...ownTags, "aws:ResourceTag/starkeep:appId": "cloud-data-server" },
          why: "Deletes an earlier domain's certificate, which auth.<domain> held.",
        },
      ];
    },
  },

  "admin-app": {
    description:
      "Admin-app role (federated Cognito user) at cli-install-cloud-data-server " +
      "start — runs the Pulumi-passphrase rotation (ssm get/put + kms via ssm) " +
      "and assumes Manager before any provisioning. Also admin-web's lookup of " +
      "the device client and the managed login domain after sign-in, and the cost " +
      "readers' Cost Explorer and report-definition reads. " +
      "Bootstrap-created role with no permissions boundary; its inline policy " +
      "is the entire cap.",
    build({ stackPrefix, accountId, region }) {
      const roleName = `${stackPrefix}-app-admin-role`;
      return {
        principalArn: assumedRoleArn(accountId, roleName, "install"),
        principalRoleName: roleName,
        identityPolicies: [
          adminAppPolicy(stackPrefix, accountId, region),
          // The managed policy the bootstrap attaches for backups (STA-309).
          {
            name: `${stackPrefix}-admin-backups`,
            policy: {
              Version: "2012-10-17",
              Statement: resolveCfnValues(adminBackupsPolicyStatements(stackPrefix)),
            },
          },
        ],
        // Admin-app is bootstrap-created (same as Manager) with no boundary.
        permissionBoundaryPolicies: [],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": "admin",
        },
      };
    },
    expectedCalls({ stackPrefix, accountId, region }): ExpectedCall[] {
      const passphraseArn = `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`;
      const managerRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-manager-role`;
      const ssmViaService = `ssm.${region}.amazonaws.com`;
      const userPoolArn = `arn:aws:cognito-idp:${region}:${accountId}:userpool/${region}_example`;
      return [
        {
          action: "sts:GetCallerIdentity",
          resource: "*",
          why: "cli-install-cloud-data-server resolves the AWS account ID up front when not in config.",
        },
        {
          action: "ssm:GetParameter",
          resource: passphraseArn,
          why: "ensurePulumiPassphrase reads the parameter (WithDecryption) to decide create-vs-skip.",
        },
        {
          action: "ssm:PutParameter",
          resource: passphraseArn,
          why: "If the parameter does not yet exist, ensurePulumiPassphrase creates it as a fresh SecureString.",
        },
        {
          action: "ssm:AddTagsToResource",
          resource: passphraseArn,
          why: "PutParameter with Tags triggers a separate ssm:AddTagsToResource authorization check (the starkeep:managed tag on initial creation).",
        },
        {
          action: "kms:Decrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": ssmViaService },
          why:
            "GetParameter WithDecryption on the SecureString (post first creation) " +
            "flows through KMS via SSM. Admin-app grants kms:Encrypt+Decrypt scoped " +
            "by kms:ViaService — must stay covered.",
        },
        {
          action: "kms:Encrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": ssmViaService },
          why: "PutParameter Type=SecureString during initial creation encrypts via KMS via SSM.",
        },
        ...[
          "cognito-idp:ListUserPoolClients",
          "cognito-idp:DescribeUserPoolClient",
          "cognito-idp:CreateUserPoolClient",
          "cognito-idp:UpdateUserPoolClient",
          "cognito-idp:DescribeManagedLoginBrandingByClient",
          "cognito-idp:CreateManagedLoginBranding",
          "cognito-idp:UpdateManagedLoginBranding",
        ].map((action) => ({
          action,
          resource: userPoolArn,
          why:
            "ensureAppSignInClients finds, creates or updates the cloud-apps and mobile-apps " +
            "clients and gives each a managed login branding style, as admin-app, before the " +
            "Manager hop. App installs rewrite the mobile-apps client's callbacks. " +
            "admin-web's routes/cognito-outputs.ts lists the clients to find the device client.",
        })),
        ...["acm:DescribeCertificate", "acm:ListCertificates"].map((action) => ({
          action,
          resource: "*",
          contextVariables: { "aws:RequestedRegion": "us-east-1" },
          why:
            'admin-web\'s "Check now" reads whether ACM has issued an external-DNS custom ' +
            "domain's certificate. CloudFront takes certificates only from us-east-1.",
        })),
        {
          action: "route53:ListHostedZones",
          resource: "*",
          why: 'admin-web\'s "Set up" runs findHostedZone to learn the DNS mode before the install.',
        },
        {
          action: "route53:GetHostedZone",
          resource: "arn:aws:route53:::hostedzone/ZONE1",
          why: "findHostedZone compares the zone's name servers with public DNS.",
        },
        {
          action: "route53:ListResourceRecordSets",
          resource: "arn:aws:route53:::hostedzone/ZONE1",
          why:
            'A custom domain\'s "Set up" (setUpBlockers) refuses a record the cloud did not ' +
            "create before it saves anything, and the check reads whether a wildcard record " +
            "still holds the name (CLOUD-SETUP-186, CLOUD-SETUP-177).",
        },
        {
          action: "cognito-idp:DescribeUserPool",
          resource: userPoolArn,
          why:
            "admin-web's routes/cognito-outputs.ts reads the pool's managed login domain " +
            "after sign-in, since the wizard no longer asks for the CognitoDomain output.",
        },
        {
          action: "ce:GetCostAndUsage",
          resource: "*",
          why:
            "The Costs section and `starkeep cloud cost` ask Cost Explorer for the month's " +
            "cost by service while the deployment's cost report is off (operator/cost-explorer.ts).",
        },
        {
          action: "cur:DescribeReportDefinitions",
          resource: "*",
          why:
            "The cost readers learn whether the deployment's report <prefix>-billing is on, " +
            "and the report switch whether the account allows a report " +
            "(admin-installer/cost-report.ts).",
        },
        {
          action: "sts:AssumeRole",
          resource: managerRoleArn,
          why:
            "installCloudDataServer's roleChain([managerRoleArn]) hops admin-app → Manager " +
            "before any provisioning runs. Without this the install never reaches Pulumi.",
        },
        ...backupCalls({ stackPrefix, accountId, region }),
      ];
    },
  },

  "backup-role": {
    description:
      "The role AWS Backup assumes to back up the deployment's DSQL cluster (STA-309). " +
      "Bootstrap-created, with no boundary; only AWS Backup may assume it.",
    build({ stackPrefix, accountId }) {
      const roleName = `${stackPrefix}-backup-role`;
      return {
        principalArn: assumedRoleArn(accountId, roleName, "AWSBackup"),
        principalRoleName: roleName,
        identityPolicies: [
          {
            name: "StarkeepBackupRolePolicy",
            policy: {
              Version: "2012-10-17",
              Statement: resolveCfnValues(backupRolePolicyStatements(stackPrefix)),
            },
          },
        ],
        permissionBoundaryPolicies: [],
        contextVariables: {},
      };
    },
    expectedCalls({ stackPrefix, accountId, region }): ExpectedCall[] {
      const cluster = `arn:aws:dsql:${region}:${accountId}:cluster/abc`;
      return [
        {
          action: "dsql:StartBackupJob",
          resource: cluster,
          contextVariables: { "aws:ResourceTag/starkeep:stackPrefix": stackPrefix },
          why: "A scheduled or on-demand job backs up the deployment's own cluster.",
        },
        ...["dsql:GetBackupJob", "dsql:GetCluster", "dsql:ListTagsForResource"].map((action) => ({
          action,
          resource: cluster,
          why: "AWS Backup reads the cluster and follows the DSQL backup job.",
        })),
        {
          action: "kms:Decrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": `dsql.${region}.amazonaws.com` },
          why: "The backup reads the cluster's data through DSQL's key.",
        },
        {
          action: "backup:DescribeBackupVault",
          resource: `arn:aws:backup:${region}:${accountId}:backup-vault:${stackPrefix}-backups`,
          why: "AWS Backup checks the target vault.",
        },
        {
          action: "tag:GetResources",
          resource: "*",
          why: "The plan's selection finds the cluster by its starkeep:stackPrefix tag.",
        },
      ];
    },
  },

  "install-cloud-data-server": {
    description:
      "cloud-data-server app role during pulumi up — broker-power + " +
      "temp-install-cloud-data-server, foundational boundary.",
    build: (input) => installCloudDataServerContext(input, []),
    expectedCalls({ stackPrefix, accountId, region }) {
      // Pulumi's full call set isn't enumerated here yet (captured traces
      // remain the primary source). What IS modeled: the passphrase reads,
      // because after admin-app creates /pulumi/passphrase as a SecureString,
      // every subsequent CDS pulumi up needs both ssm:GetParameter on that
      // parameter AND kms:Decrypt via ssm. Catching a missing kms statement
      // here is the whole point of running the simulator pre-deploy.
      const passphraseArn = `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`;
      const filesBucketArn = `arn:aws:s3:::${stackPrefix}-files-${accountId}-${region}`;
      const billingBucketArn = `arn:aws:s3:::${stackPrefix}-billing-${accountId}-${region}`;
      return [
        // ---- The availability wiring. ------------------------------------
        // The install answers 403 unless both the temp policy and the
        // foundational boundary grant these three.
        {
          action: "s3:PutBucketNotification",
          resource: filesBucketArn,
          why:
            "Subscribes the CDS Lambda to the readability events that keep stored " +
            "availability true, plus the inventory-manifest landing.",
        },
        {
          action: "s3:PutInventoryConfiguration",
          resource: filesBucketArn,
          why: "Creates the daily inventory that backstops availability when an event is lost.",
        },
        {
          action: "s3:GetInventoryConfiguration",
          resource: filesBucketArn,
          why: "Pulumi reads the inventory configuration back on every refresh.",
        },
        // ---- Bucket-setting reads. ----------------------------------------
        // The temp policy reads both buckets' settings through s3:GetBucket*
        // and s3:Get*Configuration rather than an enumeration. These are the
        // reads Pulumi's BucketV2 makes on create and refresh, so the patterns
        // provably still admit every one on both buckets.
        ...BUCKET_SETTING_READS.flatMap((action) =>
          [filesBucketArn, billingBucketArn].map((resource) => ({
            action,
            resource,
            why: "Pulumi's BucketV2 reads the bucket's settings on create and refresh.",
          })),
        ),
        {
          action: "s3:ListBucket",
          resource: billingBucketArn,
          why:
            "With the cost report going off, the install lists one key of the billing " +
            "bucket to decide whether the bucket holds report files and stays (STA-148).",
        },
        {
          action: "ssm:GetParameter",
          resource: passphraseArn,
          why: "Pulumi loads the passphrase for state encryption on every up/destroy.",
        },
        {
          action: "kms:Decrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": `ssm.${region}.amazonaws.com` },
          why: "Passphrase is a SecureString post-rotation; decryption flows through KMS via SSM.",
        },
        // ---- Scheduled jobs (STA-104). -------------------------------------
        // The dispatcher is a second function on the CDS role, with an invoke
        // config that turns retries off, woken by one EventBridge rule.
        {
          action: "lambda:CreateFunction",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-dispatcher`,
          why: "Creates the job dispatcher beside the broker.",
        },
        {
          action: "lambda:PutFunctionEventInvokeConfig",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-dispatcher`,
          why: "Sets the dispatcher's retries to zero: the next tick replaces a retry.",
        },
        {
          action: "lambda:GetFunctionEventInvokeConfig",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-dispatcher`,
          why: "Pulumi reads the invoke config back on every refresh.",
        },
        ...["events:PutRule", "events:DescribeRule", "events:PutTargets", "events:TagResource"].map(
          (action) => ({
            action,
            resource: `arn:aws:events:${region}:${accountId}:rule/${stackPrefix}-jobs-tick`,
            why: "Creates the jobs tick, rate(5 minutes), and points it at the dispatcher.",
          }),
        ),
        // ---- Push sync (STA-353). ------------------------------------------
        // The notice authorizer is a second handler on the CDS role, which
        // IoT Core invokes on each device's CONNECT.
        ...[
          "iot:CreateAuthorizer",
          "iot:UpdateAuthorizer",
          "iot:DescribeAuthorizer",
          "iot:DeleteAuthorizer",
          "iot:TagResource",
          "iot:ListTagsForResource",
        ].map((action) => ({
          action,
          resource: `arn:aws:iot:${region}:${accountId}:authorizer/${stackPrefix}-push`,
          why: "Creates, refreshes and, on uninstall, deletes the deployment's notice authorizer.",
        })),
        {
          action: "iot:DescribeEndpoint",
          resource: "*",
          why: "Reads the account's IoT data endpoint, which devices connect to for notices.",
        },
        ...["lambda:CreateFunction", "lambda:AddPermission", "lambda:GetPolicy"].map((action) => ({
          action,
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-pushauth`,
          why: "Creates the notice authorizer's function and lets IoT Core invoke it.",
        })),
        {
          action: "logs:CreateLogGroup",
          resource: `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-cloud-data-server-pushauth`,
          why: "Creates the notice authorizer's log group.",
        },
        // Landed objects' S3 events invoke the broker through its alias
        // `notices`, whose invoke config drops a throttled event.
        ...[
          "lambda:CreateAlias",
          "lambda:GetAlias",
          "lambda:UpdateAlias",
          "lambda:DeleteAlias",
          "lambda:PutFunctionEventInvokeConfig",
          "lambda:UpdateFunctionEventInvokeConfig",
          "lambda:GetFunctionEventInvokeConfig",
          "lambda:DeleteFunctionEventInvokeConfig",
          "lambda:AddPermission",
          "lambda:GetPolicy",
        ].map((action) => ({
          action,
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-api:notices`,
          why: "Creates the broker's alias for landed objects, its invoke config and S3's permission to invoke it.",
        })),
        {
          action: "lambda:PutFunctionConcurrency",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-api`,
          why:
            "The broker Lambda declares reservedConcurrentExecutions; AWS sets it via a " +
            "separate PutFunctionConcurrency call (create and update alike). Both the " +
            "temp-install-cloud-data-server policy AND the foundational boundary must grant " +
            "it — a missing grant silently fails the Lambda update. Only the CDS stack sets " +
            "reserved concurrency, so the per-app install-infra context intentionally omits it.",
        },
      ];
    },
  },

  "install-cloud-data-server-custom-domain": {
    description:
      "install-cloud-data-server for a run that names a custom domain " +
      `(${CUSTOM_DOMAIN}) and replaces the previous one (${PREVIOUS_CUSTOM_DOMAIN}).`,
    build: (input) => installCloudDataServerContext(input, [CUSTOM_DOMAIN, PREVIOUS_CUSTOM_DOMAIN]),
    expectedCalls({ stackPrefix, accountId }): ExpectedCall[] {
      const certificate = `arn:aws:acm:us-east-1:${accountId}:certificate/0000-cert`;
      const zone = "arn:aws:route53:::hostedzone/ZONE1";
      const names = "route53:ChangeResourceRecordSetsNormalizedRecordNames";
      return [
        {
          action: "route53:ListHostedZones",
          resource: "*",
          why: "findHostedZone lists the account's zones to pick the DNS mode.",
        },
        {
          action: "route53:GetHostedZone",
          resource: zone,
          why: "findHostedZone compares the zone's name servers with public DNS; Pulumi's Record reads the zone too.",
        },
        {
          action: "acm:RequestCertificate",
          resource: "*",
          why: "Pulumi (route53 mode) or the installer (external mode) requests the us-east-1 certificate.",
        },
        {
          action: "acm:AddTagsToCertificate",
          resource: certificate,
          why: "A RequestCertificate that carries tags also authorizes AddTagsToCertificate.",
        },
        {
          action: "acm:DescribeCertificate",
          resource: certificate,
          why: "The validation record, CertificateValidation's wait, and CloudFront's attach all read it.",
        },
        {
          action: "acm:ListCertificates",
          resource: "*",
          why: "The installer finds this deployment's external-mode certificates by tag.",
        },
        {
          action: "acm:ListTagsForCertificate",
          resource: certificate,
          why: "The tag match behind every external-mode lookup.",
        },
        {
          action: "acm:DeleteCertificate",
          resource: certificate,
          contextVariables: { "aws:ResourceTag/starkeep:stackPrefix": stackPrefix },
          why:
            "Removal, a change of domain, and pulumi destroy delete the certificate. Both DNS " +
            "modes tag it with the stack prefix, which the grant's condition requires.",
        },
        {
          action: "route53:ChangeResourceRecordSets",
          resource: zone,
          contextVariables: { [names]: [CUSTOM_DOMAIN] },
          why: "Route53 mode writes the A alias record at the domain.",
        },
        {
          action: "route53:ChangeResourceRecordSets",
          resource: zone,
          contextVariables: { [names]: [`_0123abcd.${CUSTOM_DOMAIN}`] },
          why: "Route53 mode writes ACM's validation record under the domain.",
        },
        {
          action: "route53:ChangeResourceRecordSets",
          resource: zone,
          contextVariables: {
            [names]: [PREVIOUS_CUSTOM_DOMAIN, `_0123abcd.${PREVIOUS_CUSTOM_DOMAIN}`],
          },
          why: "A change of domain deletes the previous domain's records.",
        },
        {
          action: "route53:GetChange",
          resource: "arn:aws:route53:::change/C0000",
          why: "Pulumi waits for each record change to reach INSYNC.",
        },
        {
          action: "route53:ListResourceRecordSets",
          resource: zone,
          why:
            "The installer's Route53-mode preflight lists the domain's records before pulumi " +
            "up, to refuse a record the stack does not own; Pulumi reads each record back on refresh.",
        },
      ];
    },
  },

  "runtime-cloud-data-server": {
    description:
      "cloud-data-server Lambda runtime — broker-power + runtime (no " +
      "temp-install), capped by the foundational boundary. Models the " +
      "AssumeRole / log-write calls the Lambda makes on every sync request. " +
      "Set APP_ID to scope the AssumeRole target to a concrete per-app role.",
    build({ stackPrefix, accountId }) {
      const roleName = `${stackPrefix}-app-cloud-data-server-role`;
      const runtime: PolicyDoc = {
        name: "runtime",
        // CDS is installed with fileAccess=[] (see builtin-installs.ts) —
        // runtime data access happens under the assumed app creds, not the
        // broker's exec creds, so AppS3SharedData isn't needed on the CDS role
        // itself.
        policy: JSON.parse(buildRuntimePolicy(stackPrefix, "cloud-data-server", [], false, false)),
      };
      return {
        principalArn: assumedRoleArn(accountId, roleName, "runtime"),
        principalRoleName: roleName,
        identityPolicies: [brokerPowerPolicy(stackPrefix, accountId), runtime],
        permissionBoundaryPolicies: [foundationalBoundary(stackPrefix)],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": "cloud-data-server",
        },
      };
    },
    expectedCalls({ stackPrefix, accountId, region, appId }) {
      // AssumeRole is the load-bearing runtime call — without it every sync
      // request 403s. Scope to a concrete per-app role ARN if APP_ID is set;
      // otherwise model the wildcard pattern the broker-power policy grants.
      const targetAppId = appId ?? "photos";
      const targetAppRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${targetAppId}-role`;
      const cdsLambdaLogGroup = `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-cloud-data-server-api`;
      return [
        {
          action: "sts:AssumeRole",
          resource: targetAppRoleArn,
          why:
            "On every /apps/{appId}/sync/{pull,push} the CDS Lambda assumes the caller's " +
            "per-app role (single-hop broker pattern, api-handler.ts:64). Both broker-power " +
            "AND the foundational boundary must grant sts:AssumeRole on the per-app role pattern.",
        },
        {
          action: "ssm:GetParameter",
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/platform/deployment-settings`,
          why: "GET /deployment/settings reads the deployment's settings document for every node and the phone.",
        },
        {
          action: "ssm:PutParameter",
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/platform/mobile-keys/${"a".repeat(64)}`,
          why: "POST /apps/starkeep-drive/mobile/keys stores a mobile app's attested key once verified.",
        },
        {
          action: "ssm:GetParameter",
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/platform/mobile-keys/${"a".repeat(64)}`,
          why: "The mobile branch reads the attested key a request names, to verify its signature.",
        },
        // ---- The credential vault (STA-10). --------------------------------
        ...["ssm:PutParameter", "ssm:DeleteParameter", "ssm:GetParameter"].map((action) => ({
          action,
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/app-creds/_vault/${targetAppId}/user-1/peloton`,
          why: "The vault stores, deletes and, for a job's run, reads one user's secret.",
        })),
        {
          action: "ssm:GetParametersByPath",
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/app-creds/_vault/${targetAppId}/user-1`,
          why: "GET /apps/<appId>/vault lists one user's secret names, read without decryption.",
        },
        {
          action: "kms:Encrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": `ssm.${region}.amazonaws.com` },
          why: "Writing a SecureString encrypts under the SSM service key.",
        },
        {
          action: "lambda:InvokeFunction",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-${targetAppId}-api`,
          why: "The job dispatcher runs one user's job by invoking the app's own function.",
        },
        {
          action: "lambda:InvokeFunction",
          resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-dispatcher`,
          why: 'The broker hands a user\'s "run now" to the dispatcher asynchronously.',
        },
        {
          action: "iot:Publish",
          resource: `arn:aws:iot:${region}:${accountId}:topic/starkeep/${stackPrefix}/lib/user-1/ch/starkeep-drive`,
          why: "The broker publishes a change notice after a write commits (STA-353).",
        },
        {
          action: "logs:CreateLogStream",
          resource: cdsLambdaLogGroup,
          why: "Lambda runtime appends a log stream per invocation under the CDS log group.",
        },
        {
          action: "logs:PutLogEvents",
          resource: cdsLambdaLogGroup,
          why: "Lambda runtime writes log events for every invocation.",
        },
      ];
    },
  },
  "install-ddl": {
    description:
      "Per-app DSQL DDL phase — install-ddl-role with temp-install-ddl-<appId> " +
      "attached, capped by the install-ddl boundary. Set APP_ID to scope.",
    build({ stackPrefix, appId, accountId }) {
      const id = requireAppId("install-ddl", appId);
      const roleName = `${stackPrefix}-install-ddl-role`;
      const tempInstallDdl: PolicyDoc = {
        name: `temp-install-ddl-${id}`,
        // Temp DDL policy content is not appId-scoped; only the policy NAME
        // varies per app.
        policy: JSON.parse(buildTempInstallDdlPolicy(stackPrefix)),
      };
      return {
        principalArn: assumedRoleArn(accountId, roleName, "install"),
        principalRoleName: roleName,
        identityPolicies: [tempInstallDdl],
        permissionBoundaryPolicies: [installDdlBoundary(stackPrefix)],
        contextVariables: {},
      };
    },
    expectedCalls({ accountId, region }) {
      // The DDL phase makes exactly one IAM-evaluated call: signing a DSQL
      // admin connection. The actual SQL (CREATE TABLE etc.) flows over a
      // postgres connection, not an IAM-checked AWS API.
      return [
        {
          action: "dsql:DbConnectAdmin",
          resource: `arn:aws:dsql:${region}:${accountId}:cluster/*`,
          why: "runAppInstallDdl signs an admin connection to the DSQL cluster.",
        },
      ];
    },
  },
  "install-infra": {
    description:
      "Per-app AWS-resource provisioning phase — install-infra-role with " +
      "temp-install-infra-<appId> attached, capped by the install-infra boundary. " +
      "Covers bundle upload + Pulumi up (Lambda/logs/APIGw). Set APP_ID to scope.",
    build({ stackPrefix, accountId, region, appId }) {
      const id = requireAppId("install-infra", appId);
      const roleName = `${stackPrefix}-install-infra-role`;
      const tempInstallInfra: PolicyDoc = {
        name: `temp-install-infra-${id}`,
        policy: JSON.parse(buildTempInstallInfraPolicy(stackPrefix, id, accountId, region)),
      };
      return {
        principalArn: assumedRoleArn(accountId, roleName, "install"),
        principalRoleName: roleName,
        identityPolicies: [tempInstallInfra],
        permissionBoundaryPolicies: [installInfraBoundary(stackPrefix)],
        contextVariables: {},
      };
    },
    expectedCalls({ stackPrefix, accountId, region, appId }): ExpectedCall[] {
      const id = requireAppId("install-infra", appId);
      const stateBucket = `${stackPrefix}-pulumi-state-${accountId}-${region}`;
      const stateKey = `arn:aws:s3:::${stateBucket}/.pulumi/stacks/${stackPrefix}-app-${id}.json`;
      const stateBucketArn = `arn:aws:s3:::${stateBucket}`;
      const artifactsBucket = `${stackPrefix}-artifacts-${accountId}-${region}`;
      const artifactsBucketArn = `arn:aws:s3:::${artifactsBucket}`;
      const artifactKey = `arn:aws:s3:::${artifactsBucket}/apps/${id}/latest/dist.zip`;
      const assetsBucketArn = `arn:aws:s3:::${stackPrefix}-app-assets-${accountId}-${region}`;
      const lambdaArn = `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-${id}-api`;
      const logGroupArn = `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-${id}-api`;
      const appRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${id}-role`;
      // The Lambda execution identity, which is deliberately *not* the app's
      // data role — that split is what stops app code reaching user data
      // directly, and install-infra may pass only this one to Lambda.
      const appExecRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${id}-exec-role`;
      return [
        // Pulumi state I/O — read/write the per-app stack file plus the
        // shared .pulumi/ metadata.
        { action: "s3:GetObject", resource: stateKey, why: "Pulumi reads existing stack state." },
        { action: "s3:PutObject", resource: stateKey, why: "Pulumi writes updated stack state." },
        {
          action: "s3:DeleteObject",
          resource: stateKey,
          why: "Pulumi removes stack state on destroy.",
        },
        {
          action: "s3:ListBucket",
          resource: stateBucketArn,
          why: "Pulumi enumerates state objects under .pulumi/.",
        },
        {
          action: "s3:GetAccelerateConfiguration",
          resource: stateBucketArn,
          why: "probePulumiStateBucket() — IAM propagation probe before Pulumi up.",
        },
        {
          action: "ssm:GetParameter",
          resource: `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`,
          why: "Pulumi loads the passphrase for state encryption.",
        },
        {
          action: "kms:Decrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": `ssm.${region}.amazonaws.com` },
          why: "Passphrase is a SecureString post-rotation; GetParameter WithDecryption flows through KMS via SSM. Without the boundary's kms:Decrypt (via ssm) statement, Pulumi up 403s before reading state.",
        },

        // Artifacts upload + Pulumi-source read of the bundle.
        {
          action: "s3:PutObject",
          resource: artifactKey,
          why: "uploadAppBundle writes apps/<appId>/latest/dist.zip.",
        },
        {
          action: "s3:GetObject",
          resource: artifactKey,
          why: "Pulumi's aws.lambda.Function reads the bundle as code source.",
        },
        {
          action: "s3:ListBucket",
          resource: artifactsBucketArn,
          why: "Pulumi enumerates artifacts under apps/<appId>/.",
        },

        // Served build output: upload, deployment record, prune.
        {
          action: "s3:PutObject",
          resource: `${assetsBucketArn}/apps/${id}/_immutable/app.3f2a.js`,
          why: "uploadStaticAssets writes the app's /_immutable/ and /_static/ files.",
        },
        {
          action: "s3:GetObject",
          resource: `${assetsBucketArn}/apps/${id}/.deployments.json`,
          why: "uploadStaticAssets reads which files the last two deployments named.",
        },
        {
          action: "s3:DeleteObject",
          resource: `${assetsBucketArn}/apps/${id}/_immutable/old.1b2c.js`,
          why: "uploadStaticAssets prunes files neither of the last two deployments named.",
        },
        {
          action: "s3:ListBucket",
          resource: assetsBucketArn,
          contextVariables: { "s3:prefix": `apps/${id}/` },
          why: "uploadStaticAssets lists apps/<appId>/ to find stale files.",
        },
        {
          action: "s3:PutObject",
          resource: `${assetsBucketArn}/sites/${id}/index.html`,
          why: "uploadStaticAssets writes the app's public site.",
        },
        {
          action: "s3:DeleteObject",
          resource: `${assetsBucketArn}/sites/${id}/old.html`,
          why: "uploadStaticAssets prunes pages the site no longer holds.",
        },
        {
          action: "s3:ListBucket",
          resource: assetsBucketArn,
          contextVariables: { "s3:prefix": `sites/${id}/` },
          why: "uploadStaticAssets lists sites/<appId>/ to find stale pages.",
        },

        // Lambda admin on the per-app function.
        {
          action: "lambda:CreateFunction",
          resource: lambdaArn,
          why: "Pulumi provisions the app's Lambda.",
        },
        { action: "lambda:DeleteFunction", resource: lambdaArn, why: "destroy path." },
        { action: "lambda:GetFunction", resource: lambdaArn, why: "Pulumi refresh." },
        { action: "lambda:GetFunctionConfiguration", resource: lambdaArn, why: "Pulumi refresh." },
        {
          action: "lambda:UpdateFunctionCode",
          resource: lambdaArn,
          why: "redeploy with new bundle.",
        },
        {
          action: "lambda:UpdateFunctionConfiguration",
          resource: lambdaArn,
          why: "env/memory/timeout updates.",
        },
        { action: "lambda:TagResource", resource: lambdaArn, why: "Pulumi tagging." },
        { action: "lambda:UntagResource", resource: lambdaArn, why: "Pulumi tagging." },
        { action: "lambda:ListTags", resource: lambdaArn, why: "Pulumi refresh." },
        {
          action: "lambda:AddPermission",
          resource: lambdaArn,
          why: "aws.lambda.Permission for APIGw → invoke.",
        },
        { action: "lambda:RemovePermission", resource: lambdaArn, why: "destroy path." },
        {
          action: "lambda:GetPolicy",
          resource: lambdaArn,
          why: "Pulumi refresh of resource-based policy.",
        },
        {
          action: "lambda:ListVersionsByFunction",
          resource: lambdaArn,
          why: "Pulumi BucketV2-style refresh read.",
        },
        {
          action: "lambda:GetFunctionCodeSigningConfig",
          resource: lambdaArn,
          why: "Pulumi refresh read.",
        },
        {
          action: "lambda:GetFunctionConcurrency",
          resource: lambdaArn,
          why: "Pulumi refresh read.",
        },
        { action: "lambda:GetFunctionUrlConfig", resource: lambdaArn, why: "Pulumi refresh read." },
        {
          action: "lambda:ListFunctionEventInvokeConfigs",
          resource: lambdaArn,
          why: "Pulumi refresh read.",
        },
        {
          action: "lambda:GetRuntimeManagementConfig",
          resource: lambdaArn,
          why: "Pulumi refresh read.",
        },

        // CloudWatch Logs: per-app log group lifecycle.
        {
          action: "logs:CreateLogGroup",
          resource: logGroupArn,
          why: "Pulumi provisions the app's log group.",
        },
        { action: "logs:DeleteLogGroup", resource: logGroupArn, why: "destroy path." },
        { action: "logs:PutRetentionPolicy", resource: logGroupArn, why: "Pulumi sets retention." },
        { action: "logs:TagResource", resource: logGroupArn, why: "Pulumi tagging." },
        { action: "logs:UntagResource", resource: logGroupArn, why: "Pulumi tagging." },
        { action: "logs:ListTagsForResource", resource: logGroupArn, why: "Pulumi refresh." },
        {
          action: "logs:DescribeLogGroups",
          resource: "*",
          why: "Pulumi list-level read (must be on *).",
        },

        // API Gateway v2: integrations + routes hung off the shared API.
        { action: "apigatewayv2:GetApi", resource: "*", why: "Pulumi reads the shared API." },
        { action: "apigatewayv2:GetApis", resource: "*", why: "Pulumi refresh." },
        {
          action: "apigatewayv2:GetAuthorizer",
          resource: "*",
          why: "Pulumi reads JWT authorizer.",
        },
        { action: "apigatewayv2:GetAuthorizers", resource: "*", why: "Pulumi refresh." },
        {
          action: "apigatewayv2:CreateIntegration",
          resource: "*",
          why: "Pulumi creates per-handler integration.",
        },
        {
          action: "apigatewayv2:UpdateIntegration",
          resource: "*",
          why: "Pulumi updates integration.",
        },
        { action: "apigatewayv2:DeleteIntegration", resource: "*", why: "destroy path." },
        { action: "apigatewayv2:GetIntegration", resource: "*", why: "Pulumi refresh." },
        { action: "apigatewayv2:GetIntegrations", resource: "*", why: "Pulumi refresh." },
        {
          action: "apigatewayv2:CreateRoute",
          resource: "*",
          why: "Pulumi creates per-handler route.",
        },
        { action: "apigatewayv2:UpdateRoute", resource: "*", why: "Pulumi updates route." },
        { action: "apigatewayv2:DeleteRoute", resource: "*", why: "destroy path." },
        { action: "apigatewayv2:GetRoute", resource: "*", why: "Pulumi refresh." },
        { action: "apigatewayv2:GetRoutes", resource: "*", why: "Pulumi refresh." },
        { action: "apigatewayv2:TagResource", resource: "*", why: "Pulumi tagging." },
        { action: "apigatewayv2:UntagResource", resource: "*", why: "Pulumi tagging." },
        { action: "apigatewayv2:ListTagsForResource", resource: "*", why: "Pulumi refresh." },

        // Legacy apigateway: namespace verbs. The pulumi-aws provider
        // creates/updates v2 integrations and routes via REST-style POSTs to
        // `/apis/{api-id}/integrations` etc. — not `/v2/*` — so the resource
        // must match `/apis/*`. (Captured-call confirmation: photos install
        // hit `apigateway:POST` on `/apis/<id>/integrations`.)
        {
          action: "apigateway:GET",
          resource: "arn:aws:apigateway:*::/apis/*",
          why: "Pulumi reads integrations/routes via legacy namespace.",
        },
        {
          action: "apigateway:POST",
          resource: "arn:aws:apigateway:*::/apis/*",
          why: "Pulumi creates integrations/routes via legacy namespace.",
        },
        {
          action: "apigateway:PATCH",
          resource: "arn:aws:apigateway:*::/apis/*",
          why: "Pulumi updates integrations/routes via legacy namespace.",
        },
        {
          action: "apigateway:PUT",
          resource: "arn:aws:apigateway:*::/apis/*",
          why: "Pulumi upserts integrations/routes via legacy namespace.",
        },
        {
          action: "apigateway:DELETE",
          resource: "arn:aws:apigateway:*::/apis/*",
          why: "destroy path via legacy namespace.",
        },
        {
          action: "apigateway:TagResource",
          resource: "arn:aws:apigateway:*::/tags/*",
          why: "Pulumi tags v2 resources via legacy namespace.",
        },
        {
          action: "apigateway:UntagResource",
          resource: "arn:aws:apigateway:*::/tags/*",
          why: "Pulumi untags v2 resources via legacy namespace.",
        },

        // STS pre-flight that Pulumi's aws provider issues for account/region
        // detection before any resource call. Always Allowed for any principal,
        // but modeled so the call ledger matches reality.
        {
          action: "sts:GetCallerIdentity",
          resource: "*",
          why: "pulumi-aws issues this on provider init to learn the calling account/region.",
        },

        // iam:PassRole — required so Pulumi can attach the app's *exec* role to
        // the new Lambda. Condition key must be set for the simulator.
        {
          action: "iam:PassRole",
          resource: appExecRoleArn,
          contextVariables: { "iam:PassedToService": "lambda.amazonaws.com" },
          why: "Pulumi's lambda.Function passes the app exec role as the Lambda execution role.",
        },
      ];
    },
  },
  "runtime-app": {
    description:
      "Per-app runtime — the assumed app role the CDS broker acts under for a " +
      "request, modeled with write access to one category. Set APP_ID to scope.",
    build({ stackPrefix, appId, accountId, bootstrapVersion }) {
      const id = requireAppId("runtime-app", appId);
      const runtime: PolicyDoc = {
        name: "runtime",
        // One granted category with write access — the ordinary shape of an
        // installed app (photos holds `image`). Category-granular rather than
        // all-access: an app that is NOT Drive is what this context models.
        policy: JSON.parse(buildRuntimePolicy(stackPrefix, id, ["image"], true, false)),
      };
      return {
        principalArn: assumedRoleArn(accountId, `${stackPrefix}-app-${id}-role`, "runtime"),
        principalRoleName: `${stackPrefix}-app-${id}-role`,
        identityPolicies: [runtime],
        permissionBoundaryPolicies: [appPermissionsBoundary(stackPrefix, bootstrapVersion)],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": id,
          // The broker tags every runtime session with the user it acts for.
          "aws:PrincipalTag/starkeep:userId": SESSION_USER,
        },
      };
    },
    expectedCalls({ stackPrefix, appId }) {
      const id = requireAppId("runtime-app", appId);
      const commonDataObject = `arn:aws:s3:::${stackPrefix}-files-*/common-data/${SESSION_USER}/image/photo.jpg`;
      return [
        {
          action: "s3:GetObject",
          resource: commonDataObject,
          why: "Reading a common-data blob in a granted category.",
        },
        {
          action: "s3:PutObject",
          resource: commonDataObject,
          why: "Writing a common-data blob in a granted category (write access granted).",
        },
        {
          action: "s3:PutObjectTagging",
          resource: commonDataObject,
          why:
            "POST /archive tags the original with starkeep:intent + starkeep:ladder — the " +
            "conjunction the Deep Archive lifecycle rule filters on. This runs under the " +
            "*calling app's* assumed role, not the broker's, so the grant must be here.",
        },
        {
          action: "s3:RestoreObject",
          resource: commonDataObject,
          why:
            "POST /thaw-archive thaws an archived original under the calling app's role. Without " +
            "the grant the endpoint records `restoring` and nothing ever becomes readable.",
        },
        {
          action: "s3:GetObject",
          resource: `arn:aws:s3:::${stackPrefix}-files-*/apps/${id}/${SESSION_USER}/syncable/blob`,
          why: "App-private reads under the session user's part of the app's own prefix.",
        },
      ];
    },
  },

  "install-manager": {
    description:
      "starkeep-manager-role during install/uninstall — mints per-app roles, " +
      "attaches/detaches temp install-ddl + install-infra policies, and chains " +
      "into the install-ddl/install-infra/app roles via sts:AssumeRole. No " +
      "permissions boundary (manager is a bootstrap-owned role).",
    build({ stackPrefix, accountId }) {
      const roleName = `${stackPrefix}-manager-role`;
      return {
        principalArn: assumedRoleArn(accountId, roleName, "install"),
        principalRoleName: roleName,
        identityPolicies: [managerPolicy(stackPrefix)],
        // Manager is created by the CloudFormation bootstrap stack and has no
        // permissions boundary attached — its inline policy IS the entire cap.
        permissionBoundaryPolicies: [],
        contextVariables: {},
      };
    },
    expectedCalls({ stackPrefix, accountId, region, appId }): ExpectedCall[] {
      const id = requireAppId("install-manager", appId);
      const appRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${id}-role`;
      const installDdlRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-install-ddl-role`;
      const installInfraRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-install-infra-role`;
      const appBoundaryArn = `arn:aws:iam::${accountId}:policy/${stackPrefix}-app-permissions-boundary`;
      const appCredsArn = `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/app-creds/${id}`;
      // The deployment's settings, under the platform's own non-secret prefix.
      const settingsArn = `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/platform/deployment-settings`;
      const ssmViaService = `ssm.${region}.amazonaws.com`;
      return [
        // ---- Mint / heal the per-app role (createAppRole). --------------
        {
          action: "iam:CreateRole",
          resource: appRoleArn,
          contextVariables: { "iam:PermissionsBoundary": appBoundaryArn },
          why: "createAppRole provisions the per-app role with the app boundary attached.",
        },
        {
          action: "iam:UpdateAssumeRolePolicy",
          resource: appRoleArn,
          why: "createAppRole catches EntityAlreadyExists and re-applies the trust policy in place.",
        },
        {
          action: "iam:PutRolePolicy",
          resource: appRoleArn,
          why: "createAppRole attaches the inline 'runtime' policy (plus optional 'broker-power').",
        },
        {
          action: "iam:DeleteRolePolicy",
          resource: appRoleArn,
          why: "uninstall sweeps any leftover inline policies before iam:DeleteRole.",
        },
        {
          action: "iam:DeleteRole",
          resource: appRoleArn,
          why: "uninstallApp tears the per-app role down.",
        },
        {
          action: "iam:GetRole",
          resource: appRoleArn,
          why: "orchestrator existence-checks the per-app role on resume.",
        },
        {
          action: "iam:GetRolePolicy",
          resource: appRoleArn,
          why: "createAppRole re-reads the trust/inline policy to detect drift.",
        },
        {
          action: "iam:ListRolePolicies",
          resource: appRoleArn,
          why: "uninstall enumerates inline policies before deleting them.",
        },

        // ---- Mutate temp policies on install-ddl / install-infra. ------
        {
          action: "iam:PutRolePolicy",
          resource: installDdlRoleArn,
          why: "attachTempInstallDdlPolicy adds temp-install-ddl-<appId> to install-ddl-role.",
        },
        {
          action: "iam:DeleteRolePolicy",
          resource: installDdlRoleArn,
          why: "detachTempInstallDdlPolicy removes the temp policy after DDL completes.",
        },
        {
          action: "iam:GetRolePolicy",
          resource: installDdlRoleArn,
          why: "Manager reads the existing temp policy on resume to detect drift.",
        },
        {
          action: "iam:ListRolePolicies",
          resource: installDdlRoleArn,
          why: "Manager sweeps orphan temp-install-ddl-<appId> entries left by interrupted runs.",
        },
        {
          action: "iam:PutRolePolicy",
          resource: installInfraRoleArn,
          why: "attachTempInstallInfraPolicy adds temp-install-infra-<appId> to install-infra-role.",
        },
        {
          action: "iam:DeleteRolePolicy",
          resource: installInfraRoleArn,
          why: "detachTempInstallInfraPolicy removes the temp policy after Pulumi up completes.",
        },
        {
          action: "iam:GetRolePolicy",
          resource: installInfraRoleArn,
          why: "Manager reads the existing temp policy on resume to detect drift.",
        },
        {
          action: "iam:ListRolePolicies",
          resource: installInfraRoleArn,
          why: "Manager sweeps orphan temp-install-infra-<appId> entries left by interrupted runs.",
        },

        // ---- Write app credentials under /app-creds/*. ------------------
        // Manager's one standing non-IAM capability, and the reason every
        // writer of this prefix hops admin-app → Manager first. Modeled here
        // because admin-web's device pairing shipped calling SSM with the
        // operator's own admin-app session, which has no grant on this prefix
        // at all — a gap nothing caught until a real handset failed to pair.
        {
          action: "ssm:PutParameter",
          resource: appCredsArn,
          why: "Install mirrors the app's HMAC signing secret into a SecureString the cloud-data-server verifier reads.",
        },
        {
          action: "ssm:AddTagsToResource",
          resource: appCredsArn,
          why: "PutParameter with Tags fires a separate authorization check on the create path (Tags and Overwrite cannot be combined, so creation is the tagging opportunity).",
        },
        {
          action: "ssm:DeleteParameter",
          resource: appCredsArn,
          why: "Uninstall deletes the app's signing credential.",
        },
        // The cloud-data-server's two signing keys sit under the same prefix,
        // written at install and deleted at uninstall, outside Pulumi state.
        ...["_cloudfront-signing", "_delegation-signing"].flatMap((name): ExpectedCall[] => {
          const arn = `arn:aws:ssm:${region}:${accountId}:parameter/${stackPrefix}/app-creds/${name}`;
          return [
            {
              action: "ssm:PutParameter",
              resource: arn,
              why: "The cloud-data-server install writes its signing key as a SecureString.",
            },
            {
              action: "ssm:DeleteParameter",
              resource: arn,
              why: "The cloud-data-server uninstall deletes its signing key.",
            },
          ];
        }),
        {
          action: "ssm:PutParameter",
          resource: settingsArn,
          why: "admin-web writes the deployment's settings through Manager; the CDS Lambda reads them for every node.",
        },
        {
          action: "ssm:GetParameter",
          resource: settingsArn,
          why: "admin-web reads the deployment's settings through Manager before editing them.",
        },
        {
          action: "kms:Encrypt",
          resource: "*",
          contextVariables: { "kms:ViaService": ssmViaService },
          why: "The app-secret writes above are Type=SecureString, which encrypts through KMS via SSM.",
        },

        // ---- Role-chain into the three downstream roles. ---------------
        {
          action: "sts:AssumeRole",
          resource: appRoleArn,
          why: "Orchestrator assumes the app role to write the install-time .keep marker.",
        },
        {
          action: "sts:AssumeRole",
          resource: installDdlRoleArn,
          why: "Orchestrator assumes install-ddl-role for the per-app DSQL DDL phase.",
        },
        {
          action: "sts:AssumeRole",
          resource: installInfraRoleArn,
          why: "Orchestrator assumes install-infra-role for bundle upload + Pulumi up.",
        },

        // ---- Pre-flight identity check. --------------------------------
        {
          action: "sts:GetCallerIdentity",
          resource: "*",
          why: "cli-install-app resolves the AWS account ID up front when not in config.",
        },
      ];
    },
  },

  "runtime-user-data-owner": {
    description:
      "Starkeep Drive's role at runtime — the identity the CDS Lambda wears " +
      "for common-record custody and for the availability paths (S3-event " +
      "ingest, inventory reconcile), capped by the user-data-owner boundary.",
    build({ stackPrefix, accountId, bootstrapVersion }) {
      const roleName = `${stackPrefix}-app-${USER_DATA_OWNER_APP_ID}-role`;
      const runtime: PolicyDoc = {
        name: "runtime",
        // Drive installs with fileAccess=all — the cross-cutting common-data/*
        // write ceiling that powers every app's common-record sync.
        policy: JSON.parse(buildRuntimePolicy(stackPrefix, USER_DATA_OWNER_APP_ID, [], true, true)),
      };
      return {
        principalArn: assumedRoleArn(accountId, roleName, "runtime"),
        principalRoleName: roleName,
        identityPolicies: [runtime],
        permissionBoundaryPolicies: [userDataOwnerBoundary(stackPrefix, bootstrapVersion)],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": USER_DATA_OWNER_APP_ID,
          "aws:PrincipalTag/starkeep:userId": SESSION_USER,
        },
      };
    },
    expectedCalls({ stackPrefix }) {
      const commonDataObject = `arn:aws:s3:::${stackPrefix}-files-*/common-data/${SESSION_USER}/image/photo.jpg`;
      return [
        {
          action: "s3:GetObject",
          resource: `arn:aws:s3:::${stackPrefix}-files-*/_starkeep/inventory/availability/2026-08-03T00-00Z/manifest.json`,
          why:
            "The daily reconcile reads the inventory manifest and its data files as Drive " +
            "(api-handler.ts handles S3 events under DRIVE_APP_ID). The report lands under a " +
            "reserved prefix that neither the common-data/* nor own-prefix grant reaches.",
        },
        {
          action: "s3:PutObjectTagging",
          resource: commonDataObject,
          why:
            "POST /archive tags an original with starkeep:intent + starkeep:ladder — the " +
            "conjunction the Deep Archive lifecycle rule filters on. Untagged, nothing archives.",
        },
        {
          action: "s3:RestoreObject",
          resource: commonDataObject,
          why:
            "POST /thaw-archive issues RestoreObject to thaw an archived original. Without the grant " +
            "the endpoint records `restoring` and thaws nothing — the exact gap item 19 closed.",
        },
      ];
    },
  },

  "install-app-role": {
    description:
      "Per-app role at install time (data-plane writes the orchestrator issues " +
      "directly under the app role: the .keep marker), and as cli:delete-app-data " +
      "recreates it to delete the app's kept files. Identity " +
      "is the inline runtime policy; capped by the app permissions boundary. " +
      "Set APP_ID to scope.",
    build({ stackPrefix, appId, accountId }) {
      const id = requireAppId("install-app-role", appId);
      const roleName = `${stackPrefix}-app-${id}-role`;
      const runtime: PolicyDoc = {
        name: "runtime",
        // fileAccess/fileAccessAll shape the policy, but the .keep write uses
        // only AppS3OwnPrefixNoUser — Manager's install session names no user
        // — so an empty-categories policy is sufficient for modeling the
        // install-time call.
        policy: JSON.parse(buildRuntimePolicy(stackPrefix, id, [], false, false)),
      };
      return {
        principalArn: assumedRoleArn(accountId, roleName, "install"),
        principalRoleName: roleName,
        identityPolicies: [runtime],
        permissionBoundaryPolicies: [appPermissionsBoundary(stackPrefix)],
        contextVariables: {
          "aws:PrincipalTag/starkeep:appId": id,
        },
      };
    },
    expectedCalls({ stackPrefix, appId }) {
      const id = requireAppId("install-app-role", appId);
      // filesBucket name follows the bootstrap convention — wildcard on the
      // account+region segment so the model matches the policy's wildcarded
      // resource ARN.
      const keepFileArn = `arn:aws:s3:::${stackPrefix}-files-*/apps/${id}/.keep`;
      return [
        {
          action: "s3:PutObject",
          resource: keepFileArn,
          why: "putAppKeepFile writes the zero-byte sentinel that marks the app's S3 presence.",
        },
        {
          action: "s3:ListBucket",
          resource: `arn:aws:s3:::${stackPrefix}-files-*`,
          contextVariables: { "s3:prefix": `apps/${id}/` },
          why: "cli:delete-app-data lists the app's whole prefix to delete the files an uninstall kept.",
        },
        {
          action: "s3:DeleteObject",
          resource: `arn:aws:s3:::${stackPrefix}-files-*/apps/${id}/user-1/syncable/photo.jpg`,
          why: "cli:delete-app-data deletes each kept file, across every user under the prefix.",
        },
      ];
    },
  },
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function listContexts(): Array<{ name: string; description: string }> {
  return Object.entries(CONTEXTS).map(([name, c]) => ({ name, description: c.description }));
}

export function buildContext(name: string, input: ContextInput): IamContext {
  const ctx = CONTEXTS[name];
  if (!ctx) {
    const available = Object.keys(CONTEXTS).join(", ");
    throw new Error(`unknown context '${name}'. Available: ${available}`);
  }
  return ctx.build(input);
}

export function expectedCallsFor(name: string, input: ContextInput): ExpectedCall[] {
  const ctx = CONTEXTS[name];
  if (!ctx) {
    const available = Object.keys(CONTEXTS).join(", ");
    throw new Error(`unknown context '${name}'. Available: ${available}`);
  }
  return ctx.expectedCalls(input);
}
