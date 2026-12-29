import { COMMON_DATA_KEY_PREFIX } from "@starkeep/protocol-primitives";

/**
 * Temporary inline policies attached to an app role during install/uninstall.
 *
 * These are attached by Manager before the provisioning work begins and
 * detached immediately after. The permissions boundary still caps everything.
 */

/**
 * The single app id permitted to use the user-data-owner permissions boundary.
 * Starkeep Drive owns the cross-cutting `common-data/*` write ceiling that powers all
 * common-record sync. Centralizing the choice here (rather than letting callers
 * pass the boundary they want) guarantees a third-party app cannot escape the
 * regular per-app boundary even if a future code path forgets to enforce it.
 *
 * Re-exported from iam.ts, which is where the rest of the installer imports it.
 */
export const USER_DATA_OWNER_APP_ID = "starkeep-drive";

/**
 * Reserved infrastructure prefix inside the files bucket where the daily S3
 * Inventory report lands. Must match the installer program's `INVENTORY_PREFIX`
 * and the CDS handler's copy — a drift means reports nothing ingests.
 */
const INVENTORY_PREFIX = "_starkeep/inventory/";

/**
 * The Lambda execution role an app's compute runs as — deliberately *not* the
 * app's data role, which holds the S3 and DSQL grants the broker mediates.
 *
 * Defined here rather than in iam.ts because the install-time PassRole grant
 * below has to name the same role the installer actually creates, and a second
 * copy of the string is how that grant came to name the wrong role. Re-exported
 * from iam.ts, which is where the rest of the installer imports it.
 */
export function appExecRoleName(stackPrefix: string, appId: string): string {
  return `${stackPrefix}-app-${appId}-exec-role`;
}

/**
 * Temp policy for the install-ddl-role. Single statement granting
 * dsql:DbConnectAdmin, used for both install and uninstall DDL.
 * Attached to ${stackPrefix}-install-ddl-role (not the app role).
 */
export function buildTempInstallDdlPolicy(stackPrefix: string): string {
  void stackPrefix; // policy content is not stack-scoped; only the role name is
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "TempInstallDdlDbConnectAdmin",
        Effect: "Allow",
        Action: "dsql:DbConnectAdmin",
        Resource: "*",
      },
    ],
  });
}

/**
 * The edge's address map (STA-409, `edge-address-publish.ts`): an app's
 * install, an address change, an uninstall of a web app and the platform's
 * sync rewrite the map line of the deployment's two functions and publish
 * them. The grant names the two functions. The wait asks the edge itself,
 * so it needs no grant. Without the map (`mapEdge` false), as for a cloud
 * data server install that predates it, the policy grants nothing on them.
 */
export function edgeAddressStatements(
  sid: string,
  stackPrefix: string,
  accountId: string,
  mapEdge: boolean,
): object[] {
  if (!mapEdge) return [];
  return [
    {
      Sid: `${sid}Functions`,
      Effect: "Allow",
      Action: [
        "cloudfront:GetFunction",
        "cloudfront:DescribeFunction",
        "cloudfront:UpdateFunction",
        "cloudfront:PublishFunction",
      ],
      Resource: [
        `arn:aws:cloudfront::${accountId}:function/${stackPrefix}-signed-out-redirect`,
        `arn:aws:cloudfront::${accountId}:function/${stackPrefix}-app-asset-host`,
      ],
    },
  ];
}

/**
 * Temp policy for the install-infra-role that holds only the address map's
 * grant, for an address change or the platform's sync, which rewrite the map
 * without deploying anything (`withEdgeAddressWriter`).
 */
export function buildTempEdgeAddressPolicy(stackPrefix: string, accountId: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: edgeAddressStatements("TempOwnAddress", stackPrefix, accountId, true),
  });
}

/**
 * Temp policy for the install-infra-role, scoped to a single app being
 * installed. Attached to ${stackPrefix}-install-infra-role under policy name
 * temp-install-infra-${appId} and detached as the install's last step, after
 * the compute stack and the address map's write. The install-infra-role itself has zero standing power at steady
 * state; this is the ephemeral grant that lets it provision the app's
 * Lambda(s), log group(s), and API Gateway routes.
 *
 * Every resource is scoped to the specific appId — concurrent installs of
 * different apps cannot affect each other because their temp policies sit
 * under different policy names on the same role with disjoint ARNs.
 */
export function buildTempInstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  accountId: string,
  region: string,
  distributionId?: string,
): string {
  const pulumiStateBucket = `${stackPrefix}-pulumi-state-${accountId}-${region}`;
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "TempInstallInfraPulumiState",
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          // Propagation probe target — see probePulumiStateBucket().
          "s3:GetAccelerateConfiguration",
        ],
        Resource: [
          `arn:aws:s3:::${pulumiStateBucket}`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/stacks/${stackPrefix}-app-${appId}.json`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/*`,
        ],
      },
      {
        Sid: "TempInstallInfraSsmPassphrase",
        Effect: "Allow",
        Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`,
      },
      {
        // SecureString — decrypt via the SSM service key.
        Sid: "TempInstallInfraSsmPassphraseKmsDecrypt",
        Effect: "Allow",
        Action: "kms:Decrypt",
        Resource: "*",
        Condition: {
          StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
        },
      },
      {
        // uploadAppBundle writes apps/<appId>/latest/dist.zip;
        // Pulumi's lambda.Function reads the same key as code source.
        Sid: "TempInstallInfraArtifacts",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:ListBucket"],
        Resource: [
          // Suffixed bucket name (see bootstrap ArtifactsBucket); wildcard
          // absorbs the account+region suffix.
          `arn:aws:s3:::${stackPrefix}-artifacts-*`,
          `arn:aws:s3:::${stackPrefix}-artifacts-*/apps/${appId}/*`,
        ],
      },
      {
        // uploadStaticAssets writes this app's /_immutable/ and /_static/
        // files, its public site and its deployment record, then deletes the
        // files neither of the last two deployments named.
        Sid: "TempInstallInfraAppAssets",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        Resource: [
          `arn:aws:s3:::${stackPrefix}-app-assets-*/apps/${appId}/*`,
          `arn:aws:s3:::${stackPrefix}-app-assets-*/sites/${appId}/*`,
        ],
      },
      {
        Sid: "TempInstallInfraAppAssetsList",
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: `arn:aws:s3:::${stackPrefix}-app-assets-*`,
        Condition: { StringLike: { "s3:prefix": [`apps/${appId}/*`, `sites/${appId}/*`] } },
      },
      {
        Sid: "TempInstallInfraLambda",
        Effect: "Allow",
        Action: [
          "lambda:CreateFunction",
          "lambda:DeleteFunction",
          "lambda:GetFunction",
          "lambda:GetFunctionConfiguration",
          "lambda:UpdateFunctionCode",
          "lambda:UpdateFunctionConfiguration",
          "lambda:TagResource",
          "lambda:UntagResource",
          "lambda:ListTags",
          // AddPermission/GetPolicy: required for aws.lambda.Permission so
          // API Gateway can invoke per-app Lambdas (G3).
          "lambda:AddPermission",
          "lambda:RemovePermission",
          "lambda:GetPolicy",
          // Refresh-time reads that Pulumi's aws.lambda.Function fires on
          // every BucketV2-style refresh.
          "lambda:ListVersionsByFunction",
          "lambda:GetFunctionCodeSigningConfig",
          "lambda:GetFunctionConcurrency",
          "lambda:GetFunctionUrlConfig",
          "lambda:ListFunctionEventInvokeConfigs",
          "lambda:GetRuntimeManagementConfig",
        ],
        Resource: `arn:aws:lambda:*:${accountId}:function:${stackPrefix}-app-${appId}-*`,
      },
      {
        Sid: "TempInstallInfraLogs",
        Effect: "Allow",
        Action: [
          "logs:CreateLogGroup",
          "logs:DeleteLogGroup",
          "logs:PutRetentionPolicy",
          "logs:TagResource",
          "logs:UntagResource",
          "logs:ListTagsForResource",
        ],
        Resource: `arn:aws:logs:*:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-${appId}-*`,
      },
      {
        // logs:DescribeLogGroups is a list-level action — AWS evaluates it
        // against the all-zeros resource, so it must be granted on "*".
        Sid: "TempInstallInfraLogsList",
        Effect: "Allow",
        Action: ["logs:DescribeLogGroups"],
        Resource: "*",
      },
      {
        Sid: "TempInstallInfraApiGatewayV2",
        Effect: "Allow",
        Action: [
          "apigatewayv2:GetApi",
          "apigatewayv2:GetApis",
          "apigatewayv2:GetAuthorizer",
          "apigatewayv2:GetAuthorizers",
          "apigatewayv2:CreateIntegration",
          "apigatewayv2:UpdateIntegration",
          "apigatewayv2:DeleteIntegration",
          "apigatewayv2:GetIntegration",
          "apigatewayv2:GetIntegrations",
          "apigatewayv2:CreateRoute",
          "apigatewayv2:UpdateRoute",
          "apigatewayv2:DeleteRoute",
          "apigatewayv2:GetRoute",
          "apigatewayv2:GetRoutes",
          "apigatewayv2:TagResource",
          "apigatewayv2:UntagResource",
          "apigatewayv2:ListTagsForResource",
        ],
        Resource: "*",
      },
      {
        // Legacy apigateway: namespace verbs for v2 integration/route paths
        // and tag operations. Despite the SDK being apigatewayv2, the
        // pulumi-aws (terraform) provider issues these as REST-style calls
        // against the `/apis/{api-id}/{integrations,routes,...}` paths, so
        // IAM evaluates them as `apigateway:VERB` on `/apis/*`. `/v2/*` is
        // kept for the (rarer) direct v2-namespace paths.
        Sid: "TempInstallInfraApiGatewayLegacy",
        Effect: "Allow",
        Action: [
          "apigateway:GET",
          "apigateway:POST",
          "apigateway:PATCH",
          "apigateway:PUT",
          "apigateway:DELETE",
          "apigateway:TagResource",
          "apigateway:UntagResource",
        ],
        Resource: [
          "arn:aws:apigateway:*::/apis",
          "arn:aws:apigateway:*::/apis/*",
          "arn:aws:apigateway:*::/v2/*",
          "arn:aws:apigateway:*::/tags/*",
        ],
      },
      {
        // Pulumi's lambda.Function CreateFunction passes the app's *exec* role
        // as the Lambda execution role; install-infra is the principal making
        // the call, so iam:PassRole is evaluated against this temp policy.
        //
        // The exec role and not the data role, and the narrowness is the point:
        // splitting the two is what stops app code reading user data directly,
        // and a PassRole that still named the data role would let an install
        // hand it straight back to a Lambda.
        Sid: "TempInstallInfraPassRoleAppToLambda",
        Effect: "Allow",
        Action: "iam:PassRole",
        Resource: `arn:aws:iam::${accountId}:role/${appExecRoleName(stackPrefix, appId)}`,
        Condition: {
          StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" },
        },
      },
      ...edgeAddressStatements(
        "TempInstallInfraOwnAddress",
        stackPrefix,
        accountId,
        distributionId !== undefined,
      ),
    ],
  });
}

/** Symmetric uninstall variant — destroy-time + refresh-read verbs. */
export function buildTempUninstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  accountId: string,
  region: string,
  distributionId?: string,
): string {
  const pulumiStateBucket = `${stackPrefix}-pulumi-state-${accountId}-${region}`;
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "TempUninstallInfraPulumiState",
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          "s3:GetAccelerateConfiguration",
        ],
        Resource: [
          `arn:aws:s3:::${pulumiStateBucket}`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/stacks/${stackPrefix}-app-${appId}.json`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/*`,
        ],
      },
      {
        Sid: "TempUninstallInfraSsmPassphrase",
        Effect: "Allow",
        Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`,
      },
      {
        Sid: "TempUninstallInfraSsmPassphraseKmsDecrypt",
        Effect: "Allow",
        Action: "kms:Decrypt",
        Resource: "*",
        Condition: {
          StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
        },
      },
      {
        // Bundle cleanup happens in deleteAppObjects which runs under app
        // creds; install-infra needs read here so Pulumi's destroy-time
        // refresh on aws.lambda.Function can re-resolve the code source.
        Sid: "TempUninstallInfraArtifacts",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:ListBucket"],
        Resource: [
          `arn:aws:s3:::${stackPrefix}-artifacts-*`,
          `arn:aws:s3:::${stackPrefix}-artifacts-*/apps/${appId}/*`,
        ],
      },
      {
        // deleteStaticAssets removes everything under apps/<appId>/ and
        // sites/<appId>/.
        Sid: "TempUninstallInfraAppAssets",
        Effect: "Allow",
        Action: "s3:DeleteObject",
        Resource: [
          `arn:aws:s3:::${stackPrefix}-app-assets-*/apps/${appId}/*`,
          `arn:aws:s3:::${stackPrefix}-app-assets-*/sites/${appId}/*`,
        ],
      },
      {
        Sid: "TempUninstallInfraAppAssetsList",
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: `arn:aws:s3:::${stackPrefix}-app-assets-*`,
        Condition: { StringLike: { "s3:prefix": [`apps/${appId}/*`, `sites/${appId}/*`] } },
      },
      {
        Sid: "TempUninstallInfraLambda",
        Effect: "Allow",
        Action: [
          "lambda:DeleteFunction",
          "lambda:GetFunction",
          "lambda:GetFunctionConfiguration",
          // RemovePermission/GetPolicy: Pulumi destroy reads & deletes the
          // resource-based policy statement before deleting the function.
          "lambda:RemovePermission",
          "lambda:GetPolicy",
          // Refresh-time reads.
          "lambda:ListVersionsByFunction",
          "lambda:GetFunctionCodeSigningConfig",
          "lambda:GetFunctionConcurrency",
          "lambda:GetFunctionUrlConfig",
          "lambda:ListFunctionEventInvokeConfigs",
          "lambda:GetRuntimeManagementConfig",
        ],
        Resource: `arn:aws:lambda:*:${accountId}:function:${stackPrefix}-app-${appId}-*`,
      },
      {
        Sid: "TempUninstallInfraLogs",
        Effect: "Allow",
        Action: ["logs:DeleteLogGroup", "logs:ListTagsForResource"],
        Resource: `arn:aws:logs:*:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-${appId}-*`,
      },
      {
        Sid: "TempUninstallInfraLogsList",
        Effect: "Allow",
        Action: ["logs:DescribeLogGroups"],
        Resource: "*",
      },
      {
        Sid: "TempUninstallInfraApiGatewayV2",
        Effect: "Allow",
        Action: [
          "apigatewayv2:GetApi",
          "apigatewayv2:GetApis",
          "apigatewayv2:GetAuthorizer",
          "apigatewayv2:GetAuthorizers",
          "apigatewayv2:GetIntegration",
          "apigatewayv2:GetIntegrations",
          "apigatewayv2:DeleteIntegration",
          "apigatewayv2:GetRoute",
          "apigatewayv2:GetRoutes",
          "apigatewayv2:DeleteRoute",
          "apigatewayv2:ListTagsForResource",
        ],
        Resource: "*",
      },
      {
        // Legacy apigateway: DELETE/Untag is needed by Pulumi destroy on
        // integrations, routes, and tag-on-* resources. The provider issues
        // these against `/apis/{api-id}/...` paths (mirror of the install
        // policy above), not `/v2/*`.
        Sid: "TempUninstallInfraApiGatewayLegacy",
        Effect: "Allow",
        Action: ["apigateway:GET", "apigateway:DELETE", "apigateway:UntagResource"],
        Resource: [
          "arn:aws:apigateway:*::/apis",
          "arn:aws:apigateway:*::/apis/*",
          "arn:aws:apigateway:*::/v2/*",
          "arn:aws:apigateway:*::/tags/*",
        ],
      },
      ...edgeAddressStatements(
        "TempUninstallInfraOwnAddress",
        stackPrefix,
        accountId,
        distributionId !== undefined,
      ),
    ],
  });
}

/** Where common data lived before the move to `common-data/` (STA-295). */
export const OLD_COMMON_DATA_KEY_PREFIX = "shared/";

/**
 * The session name that the object move gives `roleChain`, which adds a time.
 * The temporary policy grants its verbs to these sessions alone.
 */
export const MOVE_OBJECTS_SESSION = "starkeep-move-objects";

/**
 * The three operations on the old layout's objects: `survey` lists what is
 * there, `move` copies it under `common-data/`, and `cleanup` copies what
 * still lacks its copy and then deletes the originals.
 */
export type MoveObjectsWork = "survey" | "move" | "cleanup";

/**
 * Temp policy for one operation on the old layout's objects, on the
 * cloud-data-server role: the only role whose boundary reaches the files
 * bucket across members. Manager attaches it before the operation and detaches
 * it after.
 *
 * The deployed cloud data server runs as the same role, and the survey and the
 * cleanup run while it serves. The condition on `aws:userid`, which ends with
 * the session's name, holds every verb to the sessions Manager opens for the
 * operation: Lambda names its sessions after the function.
 */
export function buildTempMoveObjectsPolicy(filesBucket: string, work: MoveObjectsWork): string {
  const bucket = `arn:aws:s3:::${filesBucket}`;
  const session = { "aws:userid": `*:${MOVE_OBJECTS_SESSION}-*` };
  const copies = work !== "survey";
  // The survey before a cleanup compares the originals with their copies.
  const prefixes = [`${OLD_COMMON_DATA_KEY_PREFIX}*`, `${COMMON_DATA_KEY_PREFIX}*`];
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "TempMoveListPrefixes",
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: bucket,
        Condition: { StringLike: { ...session, "s3:prefix": prefixes } },
      },
      {
        // An operation that copies lists the uploads in progress, which S3
        // scopes to no prefix. The survey reads whether the bucket archives.
        Sid: "TempMoveBucketReads",
        Effect: "Allow",
        Action: copies ? "s3:ListBucketMultipartUploads" : "s3:GetIntelligentTieringConfiguration",
        Resource: bucket,
        Condition: { StringLike: session },
      },
      {
        Sid: "TempMoveOldObjects",
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          // A copy carries the tags that the archive rule reads.
          ...(copies ? ["s3:GetObjectTagging", "s3:AbortMultipartUpload"] : []),
          ...(work === "cleanup" ? ["s3:DeleteObject"] : []),
        ],
        Resource: `${bucket}/${OLD_COMMON_DATA_KEY_PREFIX}*`,
        Condition: { StringLike: session },
      },
      ...(copies
        ? [
            {
              Sid: "TempMoveNewObjects",
              Effect: "Allow",
              Action: ["s3:PutObject", "s3:PutObjectTagging"],
              Resource: `${bucket}/${COMMON_DATA_KEY_PREFIX}*`,
              Condition: { StringLike: session },
            },
          ]
        : []),
    ],
  });
}

/**
 * Temp policy for the cloud-data-server built-in app. Wider than the per-app
 * variant because cloud-data-server's Pulumi stack provisions the foundational
 * cloud resources for the deployment: the DSQL cluster, the files bucket, the
 * protocol-core Lambda function, and the API Gateway with a Cognito JWT
 * authorizer. The permissions boundary still caps the total.
 */
export function buildTempInstallCloudDataServerPolicy(
  stackPrefix: string,
  accountId: string,
  region: string,
  customDomains: readonly string[] = [],
  /**
   * The uninstall's grants: the certificate reads and deletes even when no
   * domain is in play, because the uninstall deletes every certificate tagged
   * with the prefix.
   */
  opts: { sweepCertificates?: boolean } = {},
): string {
  const appId = "cloud-data-server";
  const pulumiStateBucket = `${stackPrefix}-pulumi-state-${accountId}-${region}`;
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "TempInstallPulumiState",
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          // Used as a propagation probe: probePulumiStateBucket waits for
          // this action to succeed before handing control to Pulumi, ensuring
          // that PutRolePolicy's IAM cache propagation is complete for
          // s3:GetAccelerateConfiguration (which Pulumi reads on every
          // BucketV2 create/refresh). Probing on the known-existing state
          // bucket is the only pre-Pulumi S3 target we can use.
          "s3:GetAccelerateConfiguration",
        ],
        Resource: [
          `arn:aws:s3:::${pulumiStateBucket}`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/`,
          `arn:aws:s3:::${pulumiStateBucket}/.pulumi/*`,
        ],
      },
      {
        Sid: "TempInstallSsmPassphrase",
        Effect: "Allow",
        Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/pulumi/passphrase`,
      },
      {
        Sid: "TempInstallSsmPassphraseKmsDecrypt",
        Effect: "Allow",
        Action: "kms:Decrypt",
        Resource: "*",
        Condition: {
          StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
        },
      },
      {
        // The cluster's lifecycle and the admin connection the cloud schema
        // DDL runs over, in one statement for the role's inline-policy quota.
        Sid: "TempInstallDsql",
        Effect: "Allow",
        Action: [
          "dsql:DbConnectAdmin",
          "dsql:DbConnect",
          "dsql:CreateCluster",
          "dsql:GetCluster",
          "dsql:UpdateCluster",
          "dsql:DeleteCluster",
          "dsql:ListClusters",
          "dsql:TagResource",
          "dsql:UntagResource",
          "dsql:ListTagsForResource",
          // Pulumi/terraform-provider-aws reads this after CreateCluster.
          "dsql:GetVpcEndpointServiceName",
        ],
        Resource: "*",
      },
      {
        // Bucket-setting reads go through two patterns rather than an
        // enumeration, for the role's 10,240-character inline-policy quota. No
        // S3 object action starts with GetBucket or ends with Configuration, so
        // neither pattern reaches an object; a plain s3:Get* would, because the
        // bucket glob also matches object ARNs. Writes stay enumerated.
        Sid: "TempInstallS3Bucket",
        Effect: "Allow",
        Action: [
          "s3:CreateBucket",
          "s3:DeleteBucket",
          "s3:ListBucket",
          "s3:GetBucket*",
          "s3:Get*Configuration",
          "s3:PutBucketPolicy",
          "s3:DeleteBucketPolicy",
          "s3:PutBucketTagging",
          "s3:PutBucketVersioning",
          "s3:PutBucketCORS",
          "s3:PutBucketPublicAccessBlock",
          "s3:PutBucketOwnershipControls",
          "s3:PutEncryptionConfiguration",
          // Needed alongside CreateBucket/PutBucketVersioning to create the
          // files bucket with Object Lock enabled. The flag only — no
          // bucket-level default retention is ever written.
          "s3:PutBucketObjectLockConfiguration",
          // Writing the single tag-filtered Deep Archive rule (media plan item 18).
          "s3:PutLifecycleConfiguration",
          // Subscribing the CDS Lambda to the readability events (lifecycle
          // transition / restore completed / restore expired) that keep stored
          // availability true, plus the inventory-manifest landing. Without the
          // Put the notification is never written and availability silently has
          // no source — the read alone only lets Pulumi read what isn't there.
          "s3:PutBucketNotification",
          // Creates the daily availability inventory.
          "s3:PutInventoryConfiguration",
        ],
        Resource: `arn:aws:s3:::${stackPrefix}-files-*`,
      },
      {
        // The cost-and-usage-report bucket: Pulumi creates it, locks it down
        // and reads its settings, and writes nothing else. An ephemeral
        // stack's destroy empties it of the test object AWS's billing service
        // writes: it lists the object versions and deletes each one by version
        // ID, even in an unversioned bucket. IAM's `*` spans `/`, so the
        // bucket's resource covers its objects; no action here reads or
        // writes one. `s3:DeleteObject*` also admits the tag deletes, and
        // spends fewer of the role's inline-policy characters than the two
        // verbs it needs.
        Sid: "TempInstallBillingBucket",
        Effect: "Allow",
        Action: [
          "s3:CreateBucket",
          "s3:DeleteBucket",
          "s3:ListBucket",
          "s3:ListBucketVersions",
          "s3:DeleteObject*",
          "s3:GetBucket*",
          "s3:Get*Configuration",
          "s3:PutBucketPolicy",
          "s3:DeleteBucketPolicy",
          "s3:PutBucketTagging",
          "s3:PutBucketVersioning",
          "s3:PutBucketPublicAccessBlock",
          "s3:PutBucketOwnershipControls",
          "s3:PutEncryptionConfiguration",
        ],
        Resource: `arn:aws:s3:::${stackPrefix}-billing-*`,
      },
      {
        Sid: "TempInstallS3FilesObjects",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        Resource: [`arn:aws:s3:::${stackPrefix}-files-*/*`],
      },
      {
        Sid: "TempInstallLambda",
        Effect: "Allow",
        Action: [
          "lambda:CreateFunction",
          "lambda:DeleteFunction",
          "lambda:UpdateFunctionCode",
          "lambda:UpdateFunctionConfiguration",
          "lambda:TagResource",
          "lambda:UntagResource",
          "lambda:AddPermission",
          "lambda:RemovePermission",
          "lambda:PublishVersion",
          // The broker Lambda declares reservedConcurrentExecutions (its hard
          // dollar ceiling); AWS sets that via a separate PutFunctionConcurrency
          // call on both create and update, so the install needs the write verb
          // in addition to the reads. Only the cloud-data-server stack sets
          // reserved concurrency — per-app installs don't, so the install-infra
          // temp policy deliberately carries only the reads.
          "lambda:PutFunctionConcurrency",
          // The invoke configs that turn retries off, the job dispatcher's and
          // the landed objects' (STA-353): Put, Update and
          // DeleteFunctionEventInvokeConfig. The short pattern also names the
          // event source mapping verbs, which a grant on function ARNs never
          // authorizes: their resource is the mapping, or `*` for Create.
          "lambda:*Event*",
          // The broker's alias `notices`, which landed objects' S3 events
          // invoke: CreateAlias, UpdateAlias and DeleteAlias.
          "lambda:*Alias",
          // Every read Pulumi makes on a refresh: GetFunction,
          // GetFunctionConfiguration, GetPolicy, GetFunctionConcurrency,
          // GetFunctionCodeSigningConfig, GetFunctionUrlConfig,
          // GetRuntimeManagementConfig (G9k), GetFunctionEventInvokeConfig,
          // ListTags, ListVersionsByFunction and ListFunctionEventInvokeConfigs.
          // Two patterns rather than the eleven verbs: the role's inline
          // policies sit at IAM's quota, and a read grants no write.
          "lambda:Get*",
          "lambda:List*",
        ],
        Resource: `arn:aws:lambda:*:${accountId}:function:${stackPrefix}-app-${appId}-*`,
      },
      {
        // The job dispatcher's five-minute tick: every verb, on the one rule.
        // A scheduled rule invokes the dispatcher through the function's
        // resource policy, so no role is passed. One wildcard rather than the
        // nine verbs Pulumi uses keeps the role's inline policies within
        // IAM's quota.
        //
        // The same statement carries every IoT verb on the notice authorizer
        // (STA-353), on its one name: create, update, describe, tag and
        // delete. Each service's verbs apply only to its own resource type.
        // Enumerating the seven verbs in a statement of their own would cost
        // the custom domain about 70 characters of its length cap. The
        // foundational boundary denies `iot:SetDefaultAuthorizer`. The
        // uninstall holds the same policy, and Pulumi's delete sets the
        // authorizer INACTIVE before it deletes it.
        Sid: "TempInstallJobsTick",
        Effect: "Allow",
        Action: ["events:*", "iot:*"],
        Resource: [
          `arn:aws:events:*:${accountId}:rule/${stackPrefix}-jobs-tick`,
          `arn:aws:iot:*:${accountId}:authorizer/${stackPrefix}-push`,
        ],
      },
      {
        Sid: "TempInstallLogs",
        Effect: "Allow",
        Action: [
          "logs:CreateLogGroup",
          "logs:DeleteLogGroup",
          "logs:PutRetentionPolicy",
          "logs:TagResource",
          "logs:UntagResource",
          "logs:ListTagsForResource",
        ],
        Resource: `arn:aws:logs:*:${accountId}:log-group:/aws/lambda/${stackPrefix}-app-${appId}-*`,
      },
      {
        // List-level actions — must be granted on Resource:"*". IoT's
        // DescribeEndpoint names the account's notice endpoint (STA-353).
        Sid: "TempInstallLogsList",
        Effect: "Allow",
        Action: ["logs:DescribeLogGroups", "iot:DescribeEndpoint"],
        Resource: "*",
      },
      {
        Sid: "TempInstallApiGateway",
        Effect: "Allow",
        Action: [
          "apigatewayv2:CreateApi",
          "apigatewayv2:UpdateApi",
          "apigatewayv2:DeleteApi",
          "apigatewayv2:GetApi",
          "apigatewayv2:GetApis",
          "apigatewayv2:CreateAuthorizer",
          "apigatewayv2:UpdateAuthorizer",
          "apigatewayv2:DeleteAuthorizer",
          "apigatewayv2:GetAuthorizer",
          "apigatewayv2:GetAuthorizers",
          "apigatewayv2:CreateStage",
          "apigatewayv2:UpdateStage",
          "apigatewayv2:DeleteStage",
          "apigatewayv2:GetStage",
          "apigatewayv2:GetStages",
          "apigatewayv2:CreateIntegration",
          "apigatewayv2:UpdateIntegration",
          "apigatewayv2:DeleteIntegration",
          "apigatewayv2:GetIntegration",
          "apigatewayv2:GetIntegrations",
          "apigatewayv2:CreateRoute",
          "apigatewayv2:UpdateRoute",
          "apigatewayv2:DeleteRoute",
          "apigatewayv2:GetRoute",
          "apigatewayv2:GetRoutes",
          "apigatewayv2:CreateApiMapping",
          "apigatewayv2:UpdateApiMapping",
          "apigatewayv2:DeleteApiMapping",
          "apigatewayv2:TagResource",
          "apigatewayv2:UntagResource",
          "apigatewayv2:ListTagsForResource",
        ],
        Resource: "*",
      },
      {
        // v2 HTTP API create/update/delete paths authorize against the legacy
        // `apigateway` IAM namespace with REST-method action names. The IAM
        // resource uses the un-prefixed path (e.g. /apis, /apis/*) rather than
        // /v2/apis — both forms appear in practice depending on the SDK version.
        // TagResource/UntagResource also fire under the legacy namespace when
        // tagging stages, integrations, and routes.
        Sid: "TempInstallApiGatewayRestActions",
        Effect: "Allow",
        Action: [
          "apigateway:GET",
          "apigateway:POST",
          "apigateway:PATCH",
          "apigateway:PUT",
          "apigateway:DELETE",
          "apigateway:TagResource",
          "apigateway:UntagResource",
        ],
        Resource: [
          "arn:aws:apigateway:*::/apis",
          "arn:aws:apigateway:*::/apis/*",
          "arn:aws:apigateway:*::/v2/*",
          "arn:aws:apigateway:*::/tags/*",
        ],
      },
      {
        Sid: "TempInstallPassRoleToLambda",
        Effect: "Allow",
        Action: "iam:PassRole",
        Resource: `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${appId}-role`,
        Condition: {
          StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" },
        },
      },
      {
        Sid: "TempInstallCur",
        Effect: "Allow",
        Action: [
          "cur:PutReportDefinition",
          "cur:DescribeReportDefinitions",
          "cur:DeleteReportDefinition",
          "cur:ListTagsForResource",
          "cur:TagResource",
          "cur:UntagResource",
        ],
        Resource: "*",
      },
      {
        // Platform-owned CloudFront distribution + URL-signing key material
        // (Part A/B of the CloudFront plan). The CDS Pulumi program creates a
        // distribution, an S3-origin Origin Access Control, a common-data-files
        // cache policy, an RSA public key + key group, and the
        // signed-out-redirect and common-data-file-path viewer-request functions;
        // it also *reads* the
        // AWS-managed cache/origin-request policies by name (CachingOptimized,
        // CachingDisabled, AllViewerExceptHostHeader) via getCachePolicy /
        // getOriginRequestPolicy, which issue List*/Get* calls. CloudFront is
        // global and these actions authorize against Resource:"*" (public
        // keys, key groups, OAC, cache policies, and every List/Create call
        // have no resource-level ARN). This is the ephemeral install grant,
        // detached after install; the foundational boundary caps it (cloudfront:*).
        // Writes are enumerated (not cloudfront:*) so the actual grant stays
        // auditable — the boundary is the wildcard ceiling, this is the
        // specific need. Reads go through Get* and List* for the role's
        // inline-policy quota: they already span every distribution in the
        // account, and no CloudFront read returns user data or key material.
        Sid: "TempInstallCloudFront",
        Effect: "Allow",
        Action: [
          "cloudfront:Get*",
          "cloudfront:List*",
          // Distribution lifecycle + tagging.
          "cloudfront:CreateDistribution",
          "cloudfront:CreateDistributionWithTags",
          "cloudfront:UpdateDistribution",
          "cloudfront:DeleteDistribution",
          "cloudfront:TagResource",
          "cloudfront:UntagResource",
          // One suffix pattern per resource type below, for the role's
          // inline-policy quota. Each matches only that type's own verbs:
          // Create, Update and Delete, plus reads already granted above.
          //
          // Origin Access Control (S3 origin lockdown).
          "cloudfront:*OriginAccessControl",
          // The distribution's own policies: the cache policies for common-data/*
          // and /public-shares/*, and the frame header on page behaviors
          // (ACCESS-247). One pattern for both types keeps the role inside
          // its inline-policy quota.
          "cloudfront:*Policy",
          // URL-signing public key + key group.
          "cloudfront:*PublicKey",
          "cloudfront:*KeyGroup",
          // The viewer-request functions (signed-out-redirect on the default
          // behavior, common-data-file-path on common-data/*): Create, Describe (the ETag that update and delete both
          // require), Update, Publish (the resource sets publish: true),
          // Delete, and Test, which runs a function and changes nothing.
          "cloudfront:*Function",
          // The own-address store of a stack from before STA-409: Pulumi's
          // refresh describes it, and the update deletes it once
          // (CLOUD-SETUP-380). Nothing else calls the store's API, which
          // bills every call. The pattern matches DescribeKeyValueStore and
          // DeleteKeyValueStore and no other action, in the length of the
          // single pattern before it, since this policy sits near IAM's size
          // limit (cds-inline-policy-size.test.ts).
          "cloudfront:De*KeyValueStore",
        ],
        Resource: "*",
      },
      {
        // First dsql:CreateCluster in an account may need the DSQL
        // service-linked role auto-created (G9i). This lives on the CDS
        // temp policy specifically because cloud-data-server is the only
        // identity that ever creates the DSQL cluster; per-app installs
        // never run dsql:CreateCluster and intentionally do not carry this
        // grant. Scoped to the DSQL service principal so no other SLRs can
        // be created from this grant.
        Sid: "TempInstallCreateDsqlServiceLinkedRole",
        Effect: "Allow",
        Action: "iam:CreateServiceLinkedRole",
        Resource: "*",
        Condition: {
          StringEquals: { "iam:AWSServiceName": "dsql.amazonaws.com" },
        },
      },
      ...customDomainStatements(stackPrefix, customDomains, opts.sweepCertificates ?? false),
    ],
  });
}

/**
 * The grants an install needs for the distribution's custom domain, or none
 * when the install names no domain. With `sweepCertificates`, the uninstall's
 * certificate grants come without any domain's record grants.
 *
 * `customDomains` holds the domain this install attaches and any domain the
 * previous install attached, so a removal or a change can still delete the old
 * domain's records. One statement set serves both DNS modes, because the
 * installer learns the mode only after this policy is attached.
 *
 * Record writes are held to the domains' own names: the domain itself and its
 * wildcard name, for the alias records (STA-95), and `_*.<domain>`, the shape
 * of ACM's validation record. Route53 compares lowercase names without the
 * trailing dot, with the wildcard's `*` escaped as `\052`. The wildcard entry
 * lowers the longest domain the role's inline quota allows; see
 * customDomainPolicyFits.
 */
function customDomainStatements(
  stackPrefix: string,
  customDomains: readonly string[],
  sweepCertificates: boolean,
): object[] {
  if (customDomains.length === 0 && !sweepCertificates) return [];
  return [
    {
      // Every verb but the record writes and the certificate delete, on
      // Resource "*": ACM and Route53 list calls name no resource, and one
      // statement keeps the role's inline policies under their shared
      // 10,240-character quota. A request that carries tags also needs
      // AddTagsToCertificate. CloudFront reads the certificate when the
      // distribution attaches it.
      Sid: "TempInstallCustomDomain",
      Effect: "Allow",
      Action: [
        "acm:RequestCertificate",
        "acm:DescribeCertificate",
        "acm:ListCertificates",
        "acm:AddTagsToCertificate",
        "acm:RemoveTagsFromCertificate",
        "acm:ListTagsForCertificate",
        "route53:ListHostedZones",
        "route53:GetHostedZone",
        "route53:ListResourceRecordSets",
        "route53:GetChange",
      ],
      Resource: "*",
    },
    {
      // Only this deployment's own certificates. Both DNS modes tag theirs
      // with the stack prefix, so a certificate the account holds for anything
      // else stays out of reach whatever the installer's own filter does.
      Sid: "TempInstallCustomDomainDeleteCertificate",
      Effect: "Allow",
      Action: "acm:DeleteCertificate",
      Resource: "*",
      Condition: { StringEquals: { "aws:ResourceTag/starkeep:stackPrefix": stackPrefix } },
    },
    ...(customDomains.length === 0
      ? []
      : [
          {
            Sid: "TempInstallCustomDomainRecords",
            Effect: "Allow",
            Action: "route53:ChangeResourceRecordSets",
            Resource: "arn:aws:route53:::hostedzone/*",
            Condition: {
              "ForAllValues:StringLike": {
                // Route53 normalizes the wildcard name's `*` to `\052`.
                "route53:ChangeResourceRecordSetsNormalizedRecordNames": customDomains.flatMap(
                  (d) => [d, `\\052.${d}`, `_*.${d}`],
                ),
              },
            },
          },
        ]),
  ];
}

/** The `starkeep:appId` tag on every resource of the consent pages' address. */
export const CONNECT_ADDRESS_TAG = "connect-address";

/**
 * The cloud data server's grants while the installer sets up, repairs or
 * removes the cloud's own addresses (STA-300): `connect.<domain>` for each of
 * `hosts`, the wanted name and any earlier one, and with `userPoolId` also the
 * sign-in page's `auth.<domain>`.
 *
 * The policy names each host for the domain name, its mapping and its record.
 * A delete of an API or a certificate needs the tag of this address, so the
 * cloud's own gateway and the distribution's certificate stay out of reach.
 * The foundational boundary is the ceiling, and it admits `/domainnames` since
 * the bootstrap capability `connect`, and a pool's addresses since `auth`.
 *
 * AWS gives the sign-in page a distribution of its own and asks the caller for
 * `cloudfront:UpdateDistribution`. AWS refuses the grant on one distribution,
 * so the condition holds it to calls that an AWS service makes for the role.
 */
export function buildTempDomainAddressesPolicy(
  stackPrefix: string,
  accountId: string,
  region: string,
  hosts: readonly string[],
  userPoolId?: string,
): string {
  const gateway = `arn:aws:apigateway:${region}::`;
  const ownTags = {
    StringEquals: {
      "aws:ResourceTag/starkeep:stackPrefix": stackPrefix,
      "aws:ResourceTag/starkeep:appId": CONNECT_ADDRESS_TAG,
    },
  };
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        // The list calls name no resource, and a request that carries tags
        // also needs AddTagsToCertificate.
        Sid: "DomainAddressesRead",
        Effect: "Allow",
        Action: [
          "acm:RequestCertificate",
          "acm:AddTagsToCertificate",
          "acm:DescribeCertificate",
          "acm:ListCertificates",
          "acm:ListTagsForCertificate",
          "route53:ListHostedZones",
          "route53:GetHostedZone",
          "route53:ListResourceRecordSets",
          ...(userPoolId ? ["cognito-idp:DescribeUserPoolDomain"] : []),
        ],
        Resource: "*",
      },
      {
        // The sign-in page's address holds the domain's own certificate, which
        // the distribution shares. ACM deletes no certificate in use.
        Sid: "DomainAddressesDeleteCertificate",
        Effect: "Allow",
        Action: "acm:DeleteCertificate",
        Resource: "*",
        Condition: userPoolId
          ? {
              StringEquals: {
                ...ownTags.StringEquals,
                "aws:ResourceTag/starkeep:appId": [CONNECT_ADDRESS_TAG, "cloud-data-server"],
              },
            }
          : ownTags,
      },
      ...(userPoolId
        ? [
            {
              Sid: "DomainAddressesSignIn",
              Effect: "Allow",
              Action: ["cognito-idp:CreateUserPoolDomain", "cognito-idp:DeleteUserPoolDomain"],
              Resource: `arn:aws:cognito-idp:${region}:${accountId}:userpool/${userPoolId}`,
            },
            {
              Sid: "DomainAddressesSignInDistribution",
              Effect: "Allow",
              Action: "cloudfront:UpdateDistribution",
              Resource: "*",
              Condition: { Bool: { "aws:ViaAWSService": "true" } },
            },
          ]
        : []),
      {
        // A POST on `/apis/*` adds the route, the integration and the stage.
        Sid: "DomainAddressesGateway",
        Effect: "Allow",
        Action: ["apigateway:GET", "apigateway:POST", "apigateway:TagResource"],
        Resource: [
          `${gateway}/apis`,
          `${gateway}/apis/*`,
          `${gateway}/domainnames`,
          `${gateway}/tags/*`,
        ],
      },
      {
        Sid: "DomainAddressesDeleteApi",
        Effect: "Allow",
        Action: "apigateway:DELETE",
        Resource: `${gateway}/apis/*`,
        Condition: ownTags,
      },
      ...(hosts.length === 0
        ? []
        : [
            {
              Sid: "DomainAddressesNames",
              Effect: "Allow",
              Action: [
                "apigateway:GET",
                "apigateway:POST",
                "apigateway:PATCH",
                "apigateway:DELETE",
              ],
              Resource: hosts.flatMap((host) => [
                `${gateway}/domainnames/${host}`,
                `${gateway}/domainnames/${host}/apimappings*`,
              ]),
            },
            {
              // AWS checks the tags of a new domain name as a PUT on the name's
              // tag resource, whose path holds the name's ARN in encoded form.
              Sid: "DomainAddressesTagNames",
              Effect: "Allow",
              Action: "apigateway:PUT",
              Resource: hosts.map((host) => `${gateway}/tags/*domainnames*${host}`),
            },
            {
              Sid: "DomainAddressesRecords",
              Effect: "Allow",
              Action: "route53:ChangeResourceRecordSets",
              Resource: "arn:aws:route53:::hostedzone/*",
              Condition: {
                "ForAllValues:StringEquals": {
                  "route53:ChangeResourceRecordSetsNormalizedRecordNames": hosts,
                  "route53:ChangeResourceRecordSetsRecordTypes": ["A"],
                },
              },
            },
          ]),
      {
        // The function's resource policy lets the address's own API call it.
        Sid: "DomainAddressesInvokePermission",
        Effect: "Allow",
        Action: ["lambda:AddPermission", "lambda:RemovePermission"],
        Resource: `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-api`,
      },
    ],
  });
}

/**
 * Runtime policy attached permanently to a per-app role (not temp).
 *
 * Common-data S3 access is keyed by **category** (D3): one `common-data/<category>/*`
 * resource per granted category, or `common-data/*` for Drive (`fileAccessAll`),
 * which covers the `other` catch-all. The per-extension app-layer check
 * (access_grants) is the exact confinement; this IAM ceiling is intentionally
 * category-granular.
 */
/**
 * The account portion of an IAM ARN — wildcard for cross-region or installs
 * that may not know it at policy-build time. `*` is fine here because the
 * resource path itself is fully scoped (`/${stackPrefix}/app-creds/${appId}`).
 */
/**
 * What an app's *execution* identity needs, as distinct from what its data
 * identity holds.
 *
 * These four are everything a Lambda running an app's own code requires: write
 * its logs, read the one SSM parameter holding its HMAC credential, decrypt
 * that parameter, and invoke its own sibling functions. Nothing here touches
 * user data — reaching data goes through the broker, over HMAC, with the
 * broker checking grants per type.
 *
 * Shared by {@link buildRuntimePolicy} (the data role, which needs them too
 * because the broker assumes into it) and {@link buildAppExecPolicy}. Written
 * once rather than twice: two copies of a permission list drift, and the
 * direction they drift in is always additive.
 */
export function appExecStatements(stackPrefix: string, appId: string): object[] {
  return [
    {
      Sid: "AppInvokeOwnLambdas",
      Effect: "Allow",
      Action: "lambda:InvokeFunction",
      Resource: `arn:aws:lambda:*:*:function:${stackPrefix}-app-${appId}-*`,
    },
    {
      Sid: "AppLogWrites",
      Effect: "Allow",
      Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource: `arn:aws:logs:*:*:log-group:/aws/lambda/${stackPrefix}-app-${appId}-*`,
    },
    {
      // Per-app HMAC credential lookup. Each role can fetch only its own
      // parameter; cross-app reads are denied. @starkeep/app-client uses this
      // in cloud mode to load the secret it signs every outbound /apps/*
      // request with (see app-client/src/credentials.ts).
      //
      // Singular GetParameter scoped to one name, so there is no enumeration
      // and no second app's secret to find — which is what already closes
      // cross-app impersonation, independently of the role split.
      Sid: "AppReadOwnCredsParameter",
      Effect: "Allow",
      Action: "ssm:GetParameter",
      Resource: `arn:aws:ssm:*:*:parameter/${stackPrefix}/app-creds/${appId}`,
    },
    {
      // SecureString — decrypt via the SSM service key. Scoped by the
      // kms:ViaService condition so the role can only decrypt SSM-bound
      // ciphertexts, not arbitrary KMS data keys.
      Sid: "AppReadOwnCredsParameterKmsDecrypt",
      Effect: "Allow",
      Action: "kms:Decrypt",
      Resource: "*",
      Condition: {
        StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
      },
    },
  ];
}

/**
 * The policy for an app's Lambda execution role — {@link appExecStatements}
 * and nothing else.
 *
 * The point of the separation is what is *absent*: no `s3:*`, no `dsql:*`, no
 * `sts:AssumeRole`. Until this existed, each handler ran as the app's data
 * role, which holds `s3:GetObject` on `common-data/<category>/*` and
 * `dsql:DbConnect` — so app code could read every record row of every type and
 * fetch any blob in a granted category directly, bypassing the broker, the
 * HMAC scheme and every grant check the broker performs. The manifest was not
 * binding on the app that wrote it, and no control placed in
 * `@starkeep/app-client` or at the broker could reach that.
 *
 * The data role keeps its powers. Only the *execution* identity changes, so
 * the wide grants remain but only the broker can use them, and the broker
 * checks per type.
 */
export function buildAppExecPolicy(stackPrefix: string, appId: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: appExecStatements(stackPrefix, appId),
  });
}

export function buildRuntimePolicy(
  stackPrefix: string,
  appId: string,
  categories: string[],
  hasWriteAccess: boolean,
  fileAccessAll: boolean,
): string {
  // Every common-data and app-file grant names the session's user: the broker tags
  // each session with `starkeep:userId`, so one user's request reaches only
  // that user's objects. A session that names no user (Manager's install and
  // uninstall) reaches the app's own prefix whole, and no common data.
  const user = "${aws:PrincipalTag/starkeep:userId}";
  const s3CommonDataResources: string[] = [];
  if (fileAccessAll) {
    s3CommonDataResources.push(
      `arn:aws:s3:::${stackPrefix}-files-*/${COMMON_DATA_KEY_PREFIX}${user}/*`,
    );
  } else {
    for (const category of categories) {
      s3CommonDataResources.push(
        `arn:aws:s3:::${stackPrefix}-files-*/${COMMON_DATA_KEY_PREFIX}${user}/${category}/*`,
      );
    }
  }
  const noUser = { Null: { "aws:PrincipalTag/starkeep:userId": "true" } };

  const statements: object[] = [
    {
      Sid: "AppS3OwnUserPrefix",
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      Resource: `arn:aws:s3:::${stackPrefix}-files-*/apps/${appId}/${user}/*`,
    },
    {
      // The `.keep` marker at install, and every user's files at uninstall.
      Sid: "AppS3OwnPrefixNoUser",
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      Resource: `arn:aws:s3:::${stackPrefix}-files-*/apps/${appId}/*`,
      Condition: noUser,
    },
    {
      // ListBucket is a bucket-level action. The s3:prefix condition restricts
      // enumeration to the user's part of the app's own prefix; cross-prefix
      // listing (other apps' keys, other users', common-data/* prefixes) is denied.
      Sid: "AppS3ListOwnPrefix",
      Effect: "Allow",
      Action: "s3:ListBucket",
      Resource: `arn:aws:s3:::${stackPrefix}-files-*`,
      Condition: {
        StringLike: { "s3:prefix": [`apps/${appId}/${user}/*`] },
      },
    },
    {
      // `cli:delete-app-data` enumerates the app's whole prefix to delete it,
      // under an app role it recreates for that purpose.
      Sid: "AppS3ListOwnPrefixNoUser",
      Effect: "Allow",
      Action: "s3:ListBucket",
      Resource: `arn:aws:s3:::${stackPrefix}-files-*`,
      Condition: {
        StringLike: { "s3:prefix": [`apps/${appId}/*`] },
        ...noUser,
      },
    },
    {
      Sid: "AppDsqlConnect",
      Effect: "Allow",
      Action: "dsql:DbConnect",
      Resource: "*",
    },
    ...appExecStatements(stackPrefix, appId),
  ];

  // The inventory report is read by the availability reconcile, which runs as
  // Starkeep Drive (the S3-event path in the CDS Lambda writes availability as
  // Drive, since availability is a fact about common-data blobs). The report lives
  // under a reserved infrastructure prefix, not under common-data/*, so no other
  // grant reaches it — and without this the daily backstop fails on every
  // manifest read, quietly, in a code path nothing else exercises.
  if (appId === USER_DATA_OWNER_APP_ID) {
    statements.push({
      Sid: "UserDataOwnerReadInventory",
      Effect: "Allow",
      Action: "s3:GetObject",
      Resource: `arn:aws:s3:::${stackPrefix}-files-*/${INVENTORY_PREFIX}*`,
    });
  }

  if (s3CommonDataResources.length > 0) {
    const s3Actions: string[] = [
      "s3:GetObject",
      // Thawing an archived original. A read-only app still needs it: an app
      // that may read a common-data object must be able to make it readable, or the
      // restore endpoint 403s for exactly the callers it exists to serve.
      "s3:RestoreObject",
    ];
    if (hasWriteAccess || fileAccessAll) {
      s3Actions.push(
        "s3:PutObject",
        "s3:DeleteObject",
        // Writing the intent/ladder tags the archive lifecycle rule filters on.
        // Tagging an object is asserting something about it, so it rides write
        // access rather than read.
        "s3:PutObjectTagging",
      );
    }
    statements.push({
      Sid: "AppS3SharedData",
      Effect: "Allow",
      Action: [...new Set(s3Actions)],
      Resource: [...new Set(s3CommonDataResources)],
    });
  }

  return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}
