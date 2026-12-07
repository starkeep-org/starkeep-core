import type { IamStatement, CfnValue } from "../iam-utils.js";

const SUB = (s: string): CfnValue => ({ Sub: s });

/**
 * Inline policy statements for the ${StackPrefix}-app-admin-role.
 *
 * This is the federated entry point for the human user. It grants:
 *   - Admin-app-specific operations (Cognito, CodeBuild, artifacts bucket I/O)
 *   - The ability to assume Manager so installs can proceed
 *   - Standard per-app runtime grants scoped to the admin prefix
 *
 * It does NOT grant broad dsql:DbConnectAdmin, s3:* over the whole bucket, or
 * any IAM management actions — those would violate the single-tenant model.
 * The permissions boundary is NOT applied to admin-app (it's bootstrap-created),
 * but its inline policy is manually constrained to the same spirit.
 */
export function adminAppPolicyStatements(stackPrefix: string): IamStatement[] {
  return [
    {
      Sid: "AdminAppStsIdentity",
      Effect: "Allow",
      Action: "sts:GetCallerIdentity",
      Resource: "*",
    },
    {
      Sid: "AdminAppAssumeManager",
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Resource: SUB(`arn:aws:iam::*:role/${stackPrefix}-manager-role`),
    },
    {
      Sid: "AdminAppCognito",
      Effect: "Allow",
      Action: [
        "cognito-idp:AdminCreateUser",
        "cognito-idp:AdminSetUserPassword",
        "cognito-idp:AdminGetUser",
        "cognito-idp:AdminDeleteUser",
        "cognito-idp:ListUsers",
        "cognito-idp:DescribeUserPool",
        "cognito-idp:DescribeUserPoolClient",
        // User management: the two groups, disabling and signing out.
        "cognito-idp:AdminAddUserToGroup",
        "cognito-idp:AdminRemoveUserFromGroup",
        "cognito-idp:AdminListGroupsForUser",
        "cognito-idp:ListUsersInGroup",
        "cognito-idp:AdminDisableUser",
        "cognito-idp:AdminEnableUser",
        "cognito-idp:AdminUserGlobalSignOut",
        // The cloud-apps and mobile-apps clients, which the cloud data server
        // install creates because their callbacks name the CloudFront domain,
        // and which each app install updates with its mobile callback.
        "cognito-idp:CreateUserPoolClient",
        "cognito-idp:UpdateUserPoolClient",
        "cognito-idp:ListUserPoolClients",
        "cognito-idp:CreateManagedLoginBranding",
        "cognito-idp:UpdateManagedLoginBranding",
        "cognito-idp:DescribeManagedLoginBrandingByClient",
      ],
      Resource: { GetAtt: "UserPool.Arn" },
    },
    {
      Sid: "AdminAppS3ListOwnPrefix",
      Effect: "Allow",
      Action: "s3:ListBucket",
      Resource: SUB(`arn:aws:s3:::${stackPrefix}-files-*`),
      Condition: { StringLike: { "s3:prefix": "apps/admin/*" } },
    },
    {
      Sid: "AdminAppS3OwnPrefix",
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      Resource: SUB(`arn:aws:s3:::${stackPrefix}-files-*/apps/admin/*`),
    },
    {
      Sid: "AdminAppS3ListBilling",
      Effect: "Allow",
      Action: "s3:ListBucket",
      Resource: SUB(`arn:aws:s3:::${stackPrefix}-billing-*`),
    },
    {
      Sid: "AdminAppS3ReadBilling",
      Effect: "Allow",
      Action: "s3:GetObject",
      Resource: SUB(`arn:aws:s3:::${stackPrefix}-billing-*/*`),
    },
    {
      // Admin-web's "Check now" on a custom domain whose DNS lives outside
      // this account: reads whether ACM has issued the domain's certificate.
      // CloudFront takes certificates only from us-east-1.
      Sid: "AdminAppReadCertificates",
      Effect: "Allow",
      Action: ["acm:DescribeCertificate", "acm:ListCertificates"],
      Resource: "*",
      Condition: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
    },
    {
      // A custom domain's "Set up", in Admin and `starkeep cloud domain set`:
      // finds whether the domain's zone lives in this account, as the install
      // will, so the operator sees the records the install adds before
      // approving them. Reads the zone's records too, so a record the cloud
      // did not create stops the setup before anything is saved
      // (CLOUD-SETUP-186), and an app's own address that a record at
      // <appId>.<domain> would hide is refused (APP-LIFE-300). Reads only; no
      // record writes.
      Sid: "AdminAppReadHostedZones",
      Effect: "Allow",
      Action: [
        "route53:ListHostedZones",
        "route53:GetHostedZone",
        "route53:ListResourceRecordSets",
      ],
      Resource: "*",
    },
    {
      // The Costs section and `starkeep cloud cost`: the month's cost by
      // service from Cost Explorer while the deployment's cost report is off,
      // and the report definitions, which tell whether the report is on and
      // whether the account allows one. Account-wide billing reads, the same
      // class as the billing bucket read above. Neither API takes a resource.
      Sid: "AdminAppCostRead",
      Effect: "Allow",
      Action: ["ce:GetCostAndUsage", "cur:DescribeReportDefinitions"],
      Resource: "*",
    },
    {
      Sid: "AdminAppDsqlConnect",
      Effect: "Allow",
      Action: "dsql:DbConnect",
      Resource: "*",
    },
    {
      Sid: "AdminAppLogWrites",
      Effect: "Allow",
      Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource: SUB(`arn:aws:logs:*:*:log-group:/aws/lambda/${stackPrefix}-app-admin-*`),
    },
    // The admin-installer creates /pulumi/passphrase as a SecureString on
    // first cloud-data-server install (CloudFormation can't create
    // SecureString SSM parameters itself). Create-if-missing thereafter —
    // the passphrase must stay stable once any Pulumi state exists. Read+
    // write are scoped to that one parameter.
    {
      Sid: "AdminAppEnsurePulumiPassphrase",
      Effect: "Allow",
      Action: ["ssm:GetParameter", "ssm:PutParameter", "ssm:AddTagsToResource"],
      Resource: SUB(`arn:aws:ssm:*:*:parameter/${stackPrefix}/pulumi/passphrase`),
    },
    {
      Sid: "AdminAppPulumiPassphraseKms",
      Effect: "Allow",
      Action: ["kms:Encrypt", "kms:Decrypt"],
      Resource: "*",
      Condition: {
        StringEquals: { "kms:ViaService": SUB("ssm.${AWS::Region}.amazonaws.com") },
      },
    },
  ];
}
