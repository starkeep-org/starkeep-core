import type { IamStatement } from "../iam-utils.js";

/**
 * Policy statements for the ${StackPrefix}-foundational-permissions-boundary
 * managed policy.
 *
 * This boundary is attached only to roles that perform foundational, one-time
 * infrastructure provisioning that the regular per-app boundary intentionally
 * forbids — currently just ${StackPrefix}-app-cloud-data-server-role. It
 * permits DSQL cluster admin, S3 bucket admin on the well-known foundational
 * bucket name patterns, Lambda/log-group/API-Gateway admin scoped to the
 * cloud-data-server prefix, invoking any app's function (the job
 * dispatcher), the jobs tick's EventBridge rule, CloudFront admin (the platform distribution +
 * URL-signing key material), the custom domain's ACM certificate and Route53
 * records, the CUR report definition API, and a single
 * PassRole carve-out (own role, lambda only). All other iam:* actions stay
 * denied via the NotAction carve-out, so a future temp-policy bug cannot
 * accidentally grant broader IAM.
 *
 * Cloud-data-server is the sole foundational app and is always installed
 * before any other app, which is why a single magic-string check in
 * createAppRole is sufficient to route the boundary correctly.
 */
export function foundationalPermissionsBoundaryStatements(stackPrefix: string): IamStatement[] {
  const cdsAppId = "cloud-data-server";

  const apigatewayv2Verbs = [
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
  ];

  return [
    {
      Sid: "DsqlCluster",
      Effect: "Allow",
      Action: [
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
        "dsql:DbConnect",
        "dsql:DbConnectAdmin",
      ],
      Resource: "*",
    },
    {
      Sid: "S3Buckets",
      Effect: "Allow",
      Action: [
        "s3:CreateBucket",
        "s3:DeleteBucket",
        "s3:ListBucket",
        // Every bucket-setting read, as two patterns.
        //
        // Enumerating these individually pushed this policy past AWS's
        // 6144-character managed-policy ceiling, and the enumeration was buying
        // nothing: Pulumi's BucketV2 reads most of them on every refresh, and
        // the list only ever grew.
        //
        // The patterns, not the Resource, keep object reads out. IAM's `*` in
        // a resource ARN spans `/`, so the bucket globs below also match every
        // object in both buckets, and a plain `s3:Get*` here admitted
        // GetObject, GetObjectVersion and the other object reads on all of
        // them. No S3 object action starts with GetBucket or ends with
        // Configuration, so these two admit only bucket-setting reads,
        // including any AWS adds later under the same names.
        //
        // This is the *ceiling*, not a grant. The install-time temp policy
        // grants the same two patterns on each bucket separately.
        "s3:GetBucket*",
        "s3:Get*Configuration",
        // Writes stay enumerated. A `s3:Put*` here would admit
        // PutBucketPolicy-class changes nobody has asked for, and the whole
        // point of a boundary is that the dangerous half is explicit.
        "s3:PutBucketCORS",
        "s3:PutBucketPolicy",
        "s3:DeleteBucketPolicy",
        "s3:PutBucketTagging",
        "s3:PutBucketVersioning",
        "s3:PutBucketPublicAccessBlock",
        "s3:PutBucketOwnershipControls",
        "s3:PutEncryptionConfiguration",
        // Creating the files bucket with `objectLockEnabled` requires this in
        // addition to CreateBucket and PutBucketVersioning — AWS treats the
        // creation-time flag as writing the lock configuration. The flag only:
        // a bucket-level default retention is never written.
        "s3:PutBucketObjectLockConfiguration",
        // The single tag-filtered Deep Archive rule.
        "s3:PutLifecycleConfiguration",
        // The availability machinery: the event
        // subscription that keeps stored availability true, and the daily
        // inventory that backstops it. Both are writes, so neither rides the
        // read patterns above — a boundary that omits them caps the
        // install below what the temp policy grants and the apply 403s.
        "s3:PutBucketNotification",
        "s3:PutInventoryConfiguration",
      ],
      Resource: [`arn:aws:s3:::${stackPrefix}-files-*`, `arn:aws:s3:::${stackPrefix}-billing-*`],
    },
    {
      // The files bucket only. Nothing under this role reads or writes a
      // billing-bucket object: AWS's billing service writes the cost reports
      // through the bucket policy, and admin-app reads them under its own
      // policy.
      Sid: "S3Objects",
      Effect: "Allow",
      Action: [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        // The move to the common data layout (STA-295): a copy carries the
        // object's tags, and an upload in progress under the old prefix ends.
        "s3:GetObjectTagging",
        "s3:PutObjectTagging",
        "s3:AbortMultipartUpload",
      ],
      Resource: [
        `arn:aws:s3:::${stackPrefix}-files-*/*`,
        // cds bundle is shipped via pulumi.asset.FileArchive (Pulumi's own
        // asset machinery uploads it as part of stack state), not via the
        // cds role PUTing to the artifacts bucket — so no artifacts grant
        // is needed here. If cds ever switches to S3-sourced Lambda code,
        // re-add an `${stackPrefix}-artifacts-*/apps/${cdsAppId}/*` resource.
      ],
    },
    {
      // Finds the uploads in progress that the move aborts. A statement of its
      // own, because S3Buckets also names the billing bucket.
      Sid: "S3FilesUploads",
      Effect: "Allow",
      Action: "s3:ListBucketMultipartUploads",
      Resource: `arn:aws:s3:::${stackPrefix}-files-*`,
    },
    {
      // Deletes only, on the billing bucket: an ephemeral stack's destroy
      // empties it of the test object AWS's billing service writes. IAM's `*`
      // spans `/`, so the one resource covers the bucket and its objects.
      // `s3:DeleteObject*` admits DeleteObjectVersion, which the provider
      // uses, and the tag deletes.
      Sid: "BillingObjects",
      Effect: "Allow",
      Action: ["s3:ListBucketVersions", "s3:DeleteObject*"],
      Resource: `arn:aws:s3:::${stackPrefix}-billing-*`,
    },
    {
      Sid: "PulumiState",
      Effect: "Allow",
      Action: [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:ListBucket",
        "s3:GetAccelerateConfiguration",
      ],
      Resource: [
        `arn:aws:s3:::${stackPrefix}-pulumi-state-*`,
        `arn:aws:s3:::${stackPrefix}-pulumi-state-*/.pulumi/`,
        `arn:aws:s3:::${stackPrefix}-pulumi-state-*/.pulumi/*`,
      ],
    },
    {
      // The SSM parameters this role reads with ssm:GetParameter, merged
      // into one statement (union of resources) to conserve managed-policy
      // size:
      //  - /pulumi/passphrase: the Pulumi state-encryption passphrase.
      //  - /app-creds/*: per-app HMAC secrets — cloud-data-server reads any
      //    app's creds to verify HMAC-signed /apps/{appId}/* requests. The
      //    role's broker-power inline policy grants the same; the boundary
      //    admits it so the intersection holds at runtime.
      //  - /platform/*: the deployment's settings, which cloud-data-server
      //    reads to serve them. Not secret.
      // GetParametersByPath lists one user's vault names under
      // /app-creds/_vault/<appId>/<userId>, read without decryption.
      Sid: "ReadSsmParameters",
      Effect: "Allow",
      Action: ["ssm:GetParameter", "ssm:GetParametersByPath"],
      Resource: [
        `arn:aws:ssm:*:*:parameter/${stackPrefix}/pulumi/passphrase`,
        `arn:aws:ssm:*:*:parameter/${stackPrefix}/app-creds/*`,
        `arn:aws:ssm:*:*:parameter/${stackPrefix}/platform/*`,
      ],
    },
    {
      // The parameters cloud-data-server writes and deletes:
      //  - /platform/mobile-keys/*: each mobile app's attested key.
      //  - /app-creds/_vault/*: the credential vault, one SecureString per
      //    user's third-party secret. Under app-creds/ rather than
      //    platform/, because Manager may read and decrypt platform/* but
      //    only write and delete app-creds/*, so no Starkeep admin reads a
      //    user's secret through Manager.
      Sid: "WriteMobileKeys",
      Effect: "Allow",
      Action: ["ssm:PutParameter", "ssm:DeleteParameter"],
      Resource: [
        `arn:aws:ssm:*:*:parameter/${stackPrefix}/platform/mobile-keys/*`,
        `arn:aws:ssm:*:*:parameter/${stackPrefix}/app-creds/_vault/*`,
      ],
    },
    {
      // SecureString decrypt for the two SSM SecureStrings this role reads
      // (both parameters in ReadSsmParameters — the Pulumi state
      // passphrase and the per-app HMAC creds). Both decrypt via the SSM
      // service key, so a single kms:ViaService-scoped statement covers both —
      // folded together to keep this boundary under the 6144-char
      // managed-policy size limit.
      // Encrypt and GenerateDataKey: the vault writes SecureStrings under the
      // same SSM service key.
      Sid: "SsmSecureStringKmsDecrypt",
      Effect: "Allow",
      Action: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"],
      Resource: "*",
      Condition: {
        StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
      },
    },
    {
      // Every Lambda verb, on the cloud-data-server's own functions only: the
      // broker, the authorizers and the job dispatcher. A wildcard ceiling,
      // as for CloudFront and the custom domain below, because the 19
      // enumerated verbs left no room in the 6144-character limit for the
      // job dispatcher's invoke config. The install-time temp policy grants
      // the specific verbs, and only while an install runs.
      //
      // The same statement carries every IoT verb on the deployment's notice
      // topics and its notice authorizer (STA-353): the broker publishes
      // change notices, and the install creates the authorizer. A separate
      // statement would not fit the size limit. `DenyOtherIam` below denies
      // the two account-wide IoT effects.
      Sid: "Lambda",
      Effect: "Allow",
      Action: ["lambda:*", "iot:*"],
      Resource: [
        `arn:aws:lambda:*:*:function:${stackPrefix}-app-${cdsAppId}-*`,
        `arn:aws:iot:*:*:topic/starkeep/${stackPrefix}/*`,
        `arn:aws:iot:*:*:authorizer/${stackPrefix}-push`,
      ],
    },
    {
      // The job dispatcher runs one user's job by invoking that app's own
      // function, and the broker hands a "run now" to the dispatcher.
      Sid: "InvokeAppFunctions",
      Effect: "Allow",
      Action: "lambda:InvokeFunction",
      Resource: `arn:aws:lambda:*:*:function:${stackPrefix}-app-*`,
    },
    {
      // The job dispatcher's five-minute tick, `${stackPrefix}-jobs-tick`. A
      // scheduled rule invokes the dispatcher through the function's
      // resource policy, so no role is passed.
      Sid: "JobsTick",
      Effect: "Allow",
      Action: "events:*",
      Resource: `arn:aws:events:*:*:rule/${stackPrefix}-*`,
    },
    {
      // Every log verb on the cloud-data-server's own log groups: a wildcard
      // ceiling, as for Lambda above, which made room for the IoT grants.
      // The temp policy grants the specific verbs.
      Sid: "Logs",
      Effect: "Allow",
      Action: "logs:*",
      Resource: `arn:aws:logs:*:*:log-group:/aws/lambda/${stackPrefix}-app-${cdsAppId}-*`,
    },
    {
      // DescribeLogGroups is a list-level action — AWS evaluates it against
      // the all-zeros resource arn:aws:logs:…:log-group::log-stream:, so it
      // must be granted on Resource:"*" regardless of which group we want
      // to filter for in the API call. IoT's DescribeEndpoint, which names
      // the account's notice endpoint, authorizes on "*" too.
      Sid: "LogsList",
      Effect: "Allow",
      Action: ["logs:DescribeLogGroups", "iot:DescribeEndpoint"],
      Resource: "*",
    },
    {
      Sid: "ApiGateway",
      Effect: "Allow",
      Action: apigatewayv2Verbs,
      Resource: "*",
    },
    {
      // API Gateway v2 (HTTP APIs) tagging and several create paths still
      // authorize against the legacy `apigateway` IAM service namespace
      // using REST-method action names (apigateway:GET/POST/…), not
      // apigatewayv2:*. CreateApi is evaluated against /apis (not /v2/apis),
      // so both the un-prefixed and v2-prefixed path forms are required.
      Sid: "ApiGatewayRestActions",
      Effect: "Allow",
      Action: [
        "apigateway:GET",
        "apigateway:POST",
        "apigateway:PATCH",
        "apigateway:PUT",
        "apigateway:DELETE",
        // v2 tagging on stages/integrations/routes fires under the legacy
        // namespace (G6c).
        "apigateway:TagResource",
        "apigateway:UntagResource",
      ],
      Resource: [
        "arn:aws:apigateway:*::/apis",
        "arn:aws:apigateway:*::/apis/*",
        "arn:aws:apigateway:*::/v2/*",
        "arn:aws:apigateway:*::/tags/*",
        // The domain names and their mappings, for the consent pages'
        // address, connect.<domain> (STA-300). The boundary cannot know the
        // domain. The installer's temp policy names it, and only while the
        // installer sets up, checks or removes the address.
        "arn:aws:apigateway:*::/domainnames*",
      ],
    },
    {
      Sid: "Cur",
      Effect: "Allow",
      Action: [
        "cur:PutReportDefinition",
        "cur:DescribeReportDefinitions",
        "cur:DeleteReportDefinition",
        // Pulumi's CUR resource reads/writes tags on every refresh (G6d).
        "cur:ListTagsForResource",
        "cur:TagResource",
        "cur:UntagResource",
      ],
      Resource: "*",
    },
    {
      // Platform-owned CloudFront distribution (the CDS Pulumi program creates
      // the distribution, its S3-origin OAC, the common-data-files cache policy, and
      // the URL-signing public key + key group). CloudFront is a global service
      // whose actions almost all authorize against Resource:"*" (public keys,
      // key groups, OAC, cache policies, and all List/Create calls have no
      // resource-level ARN), so a wildcard is the only workable boundary form —
      // matching how DsqlCluster/Cur/ApiGateway are capped above. This is the
      // *ceiling*: at steady state nothing grants cloudfront:* (the temp-install
      // policy carrying the specific verbs is detached after install), so the
      // effective standing CloudFront power of the CDS role is none. Kept as a
      // single compact statement to stay under the 6144-char managed-policy
      // limit.
      Sid: "CloudFront",
      Effect: "Allow",
      Action: "cloudfront:*",
      Resource: "*",
    },
    {
      // The distribution's custom domain: its us-east-1 certificate and, when
      // the domain's zone sits in this account, the validation and alias
      // records. A wildcard ceiling for the same reason as CloudFront above,
      // and because the policy has under 20 characters to spare at the longest
      // prefix. The temp-install policy grants the specific verbs, and only
      // while an install runs, with record writes held to the domain's own
      // names. The Cognito verbs cover the address of the sign-in page,
      // auth.<domain> (STA-300), and no person, group or client. The
      // temp-domain-addresses policy names the pool.
      Sid: "CustomDomain",
      Effect: "Allow",
      Action: ["acm:*", "route53:*", "cognito-idp:*UserPoolDomain"],
      Resource: "*",
    },
    {
      // First-ever dsql:CreateCluster in an account often needs the DSQL
      // service-linked role created. AWS auto-creates SLRs when the caller
      // holds iam:CreateServiceLinkedRole for the matching service. Scoped
      // to the DSQL service principal so the DenyOtherIam
      // NotAction carve-out doesn't admit anything else (G9i).
      Sid: "IamCreateServiceLinkedRole",
      Effect: "Allow",
      Action: "iam:CreateServiceLinkedRole",
      Resource: "*",
      Condition: {
        StringEquals: {
          "iam:AWSServiceName": "dsql.amazonaws.com",
        },
      },
    },
    {
      // Broker pattern: cloud-data-server assumes the caller's per-app role on
      // every sync request to act under that app's identity. The role's inline
      // `broker-power` policy grants the same action; without this matching
      // statement in the boundary, the intersection cap denies AssumeRole at
      // runtime and every /apps/{appId}/sync/{pull,push} ends in 403.
      // TagSession: the broker tags each session with the user it acts for.
      Sid: "BrokerAssumeAppRoles",
      Effect: "Allow",
      Action: ["sts:AssumeRole", "sts:TagSession"],
      Resource: `arn:aws:iam::*:role/${stackPrefix}-app-*`,
    },
    {
      Sid: "PassRoleOwnRoleToLambda",
      Effect: "Allow",
      Action: "iam:PassRole",
      Resource: `arn:aws:iam::*:role/${stackPrefix}-app-${cdsAppId}-role`,
      Condition: {
        StringEquals: {
          "iam:PassedToService": "lambda.amazonaws.com",
        },
      },
    },
    {
      // Defense-in-depth: deny every mutating IAM verb except the two we
      // explicitly Allow above (iam:PassRole, iam:CreateServiceLinkedRole
      // gated on dsql.amazonaws.com). iam:Create* is enumerated as the
      // explicit subverbs rather than the wildcard so CreateServiceLinkedRole
      // isn't accidentally caught (G9i). Read-only iam:Get*/List* are not
      // denied — they remain implicitly denied because nothing Allows them.
      // The two IoT verbs are the account-wide effects that one deployment
      // must never cause in a shared account (STA-353): the account's
      // default authorizer and retained messages.
      Sid: "DenyOtherIam",
      Effect: "Deny",
      Action: [
        "iam:Add*",
        "iam:Attach*",
        "iam:Change*",
        "iam:CreateAccessKey",
        "iam:CreateAccountAlias",
        "iam:CreateGroup",
        "iam:CreateInstanceProfile",
        "iam:CreateLoginProfile",
        "iam:CreateOpenIDConnectProvider",
        "iam:CreatePolicy",
        "iam:CreatePolicyVersion",
        "iam:CreateRole",
        "iam:CreateSAMLProvider",
        "iam:CreateUser",
        "iam:CreateVirtualMFADevice",
        "iam:Deactivate*",
        "iam:Delete*",
        "iam:Detach*",
        "iam:Enable*",
        "iam:Generate*",
        "iam:Put*",
        "iam:Remove*",
        "iam:Reset*",
        "iam:Resync*",
        "iam:Set*",
        "iam:Tag*",
        "iam:Untag*",
        "iam:Update*",
        "iam:Upload*",
        "iot:SetDefaultAuthorizer",
        "iot:RetainPublish",
      ],
      Resource: "*",
    },
  ];
}
