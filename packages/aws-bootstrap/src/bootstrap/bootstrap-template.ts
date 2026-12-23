import { renderPolicyDocumentJson, renderStatementsYaml } from "../iam-utils.js";
import { managerPolicyStatements } from "./manager-policy.js";
import { adminAppPolicyStatements } from "./admin-app-policy.js";
import { bootstrapVersionParameterName, type BootstrapVersion } from "./bootstrap-version.js";
import {
  BOOTSTRAP_CAPABILITIES,
  bootstrapCapabilitiesParameterName,
} from "./bootstrap-capabilities.js";
import { appPermissionsBoundaryStatements } from "./permissions-boundary.js";
import { foundationalPermissionsBoundaryStatements } from "./foundational-permissions-boundary.js";
import { userDataOwnerPermissionsBoundaryStatements } from "./user-data-owner-permissions-boundary.js";
import { installDdlBoundaryStatements } from "./install-ddl-boundary.js";
import { installInfraBoundaryStatements } from "./install-infra-boundary.js";
import { adminBackupsPolicyStatements } from "./admin-backups-policy.js";
import { backupRolePolicyStatements } from "./backup-role-policy.js";

export interface GenerateBootstrapTemplateInput {
  /**
   * Which version to render. Required, because a wrong default would take
   * `shared/` away from a cloud that still keeps its files there.
   */
  version: BootstrapVersion;
  stackPrefix?: string;
  /**
   * The name the operator gives the deployment. The invitation email names it,
   * as literal text rather than a parameter: a stack update keeps a
   * parameter's old value, so a renamed re-download would change nothing.
   */
  deploymentName: string;
  /**
   * The first admin's email, written as the `AdminEmail` default. The wizard
   * passes it only for a new deployment. A re-download for an existing stack
   * omits it, so the default stays empty.
   */
  adminEmail?: string;
  /**
   * Whether an account's email address can change, written as the
   * `EmailCanChange` default. Cognito fixes this when it creates the user
   * pool, and refuses an update that changes it. Only the first setup of a new
   * cloud passes true. A render for an existing stack omits it, so a stack from
   * before the parameter takes "no" and keeps its pool.
   */
  emailCanChange?: boolean;
}

/**
 * Maximum length of StackPrefix, enforced by the template's parameter
 * constraint and the admin-web wizard input.
 *
 * Not cosmetic: every `${stackPrefix}` occurrence in a permissions-boundary
 * managed policy grows with the prefix, and the foundational boundary is the
 * closest to AWS's hard 6144-char managed-policy size limit. At length 16 it
 * renders to ~6062 chars (~82 headroom); a longer cap would risk a
 * PolicySize deploy failure. `policies.test.ts` asserts every managed policy
 * fits at exactly this length, so the cap and the boundaries stay in lockstep.
 */
export const MAX_STACK_PREFIX_LENGTH = 16;

/**
 * Where the managed login page returns a person who signs in as the admin or
 * to sync: admin-web's callback route on its default port, and the CLI's
 * one-shot listener. Cognito matches callbacks exactly, port included.
 * `@starkeep/protocol-primitives` names the same two (`localCallbackUrls`),
 * and a test holds them equal.
 */
export const LOCAL_CALLBACK_URLS = [
  "http://localhost:3000/auth/callback",
  "http://localhost:47615/callback",
] as const;

/** The cap on a deployment name, so it fits under the star on the sign-in page. */
export const MAX_DEPLOYMENT_NAME_LENGTH = 32;

/**
 * Whether `name` can name a deployment: 1 to 32 letters, digits, spaces,
 * hyphens and underscores, with single spaces between words. The set needs no
 * HTML or XML escaping and holds none of the braces of Cognito's `{username}`
 * and `{####}` placeholders.
 */
export function isDeploymentName(name: string): boolean {
  return (
    name.length <= MAX_DEPLOYMENT_NAME_LENGTH && /^[A-Za-z0-9_-]+( [A-Za-z0-9_-]+)*$/.test(name)
  );
}

/** Drops the spaces at either end of `name` and collapses each inner run to one. */
export function normalizeDeploymentName(name: string): string {
  return name.trim().replace(/ {2,}/g, " ");
}

/**
 * Single bootstrap CloudFormation template.
 *
 * Deploys into the user's own AWS account and creates the four foundational
 * roles, Cognito auth, and the Pulumi-state S3 bucket.
 * No "self-hosted vs SaaS" mode parameter — there is only one mode.
 *
 * Roles created:
 *   1. \${StackPrefix}-app-admin-role — federated entry point + admin app runtime
 *   2. \${StackPrefix}-manager-role   — pure-delegation role for install/uninstall
 *   3. Permissions boundary managed policy for Manager-minted per-app roles
 */
export function generateBootstrapTemplate(input: GenerateBootstrapTemplateInput): string {
  const stackPrefix = input.stackPrefix ?? "starkeep";
  if (!isDeploymentName(input.deploymentName)) {
    throw new Error(`Not a deployment name: ${JSON.stringify(input.deploymentName)}`);
  }
  // A single-quoted YAML scalar, so an address with an apostrophe stays valid.
  const adminEmailDefault = `'${(input.adminEmail ?? "").replace(/'/g, "''")}'`;

  const adminAppPolicyYaml = renderStatementsYaml(adminAppPolicyStatements(stackPrefix), 14);
  const managerPolicyYaml = renderStatementsYaml(managerPolicyStatements(stackPrefix), 14);
  const foundationalBoundaryPolicyYaml = renderStatementsYaml(
    foundationalPermissionsBoundaryStatements(stackPrefix),
    10,
  );
  const installDdlBoundaryPolicyYaml = renderStatementsYaml(
    installDdlBoundaryStatements(stackPrefix),
    10,
  );
  const installInfraBoundaryPolicyYaml = renderStatementsYaml(
    installInfraBoundaryStatements(stackPrefix),
    10,
  );
  // One line of JSON each: the template is near CloudFormation's inline cap.
  const boundaryPolicyJson = renderPolicyDocumentJson(
    appPermissionsBoundaryStatements(stackPrefix, input.version),
  );
  const userDataOwnerBoundaryPolicyJson = renderPolicyDocumentJson(
    userDataOwnerPermissionsBoundaryStatements(stackPrefix, input.version),
  );
  const backupRolePolicyJson = renderPolicyDocumentJson(backupRolePolicyStatements(stackPrefix));
  const adminBackupsPolicyJson = renderPolicyDocumentJson(
    adminBackupsPolicyStatements(stackPrefix),
  );
  // Never allow the scope aws.cognito.signin.user.admin, here or in
  // admin-installer's app-sign-in-clients.ts. With it, a person's own token can
  // change the account's email address past Starkeep, on every pool whose
  // addresses can change. A sign-in through the password API gets the scope
  // whatever this list says, so never allow a flow that takes a password
  // without AWS credentials either. A test in each package fails on both.
  const oauthYaml = [
    "      AllowedOAuthFlowsUserPoolClient: true",
    "      AllowedOAuthFlows:",
    "        - code",
    "      AllowedOAuthScopes:",
    "        - openid",
    "        - email",
    "      SupportedIdentityProviders:",
    "        - COGNITO",
    "      CallbackURLs:",
    ...LOCAL_CALLBACK_URLS.map((url) => `        - '${url}'`),
  ].join("\n");
  return `AWSTemplateFormatVersion: '2010-09-09'
Description: >
  Starkeep Bootstrap — creates Cognito auth, IAM roles (admin-app, manager),
  the permissions boundary for per-app roles, and the
  Pulumi-state S3 bucket. Run once per AWS account.

Parameters:
  StackPrefix:
    Type: String
    Default: ${stackPrefix}
    Description: Prefix for all Starkeep-managed resource names.
    MinLength: 1
    MaxLength: ${MAX_STACK_PREFIX_LENGTH}
    AllowedPattern: '^[a-z][a-z0-9-]*$'
  # The wizard bakes in the email it asked for only when the operator creates a
  # new deployment. A re-download for an existing stack leaves the default
  # empty: a different email reaching an update would replace the first admin.
  AdminEmail:
    Type: String
    Default: ${adminEmailDefault}
    Description: >-
      Your email address. The stack creates your Starkeep account as its first
      admin and emails you a temporary password. Leave this as it is after the
      first deploy, and add other accounts in Starkeep Admin.
  # 'yes' only in a template for a new cloud. Cognito refuses to change this on
  # an existing pool, so an update must repeat the value the stack holds. The
  # quotes keep YAML 1.1 from reading yes and no as booleans.
  EmailCanChange:
    Type: String
    Default: '${input.emailCanChange ? "yes" : "no"}'
    AllowedValues: ['yes', 'no']
    Description: >-
      Whether an account's email address can change later. AWS fixes this when
      it creates the stack. A new stack takes yes. In an update, leave the value
      as it is. If the update fails because "Existing schema attributes cannot
      be modified", update again with the other value. The failed update changes
      no account.

Conditions:
  HasAdminEmail: !Not [!Equals [!Ref AdminEmail, '']]
  HasChangeableEmail: !Equals [!Ref EmailCanChange, 'yes']

Resources:

  # Cognito User Pool
  UserPool:
    Type: AWS::Cognito::UserPool
    Properties:
      UserPoolName: !Sub '\${StackPrefix}-auth'
      # Essentials: managed login and passkeys. The live pool already runs it.
      UserPoolTier: ESSENTIALS
      AdminCreateUserConfig:
        AllowAdminCreateUserOnly: true
        InviteMessageTemplate:
          EmailSubject: 'Your Starkeep account'
          # Cognito sends this as HTML. The password sits alone in its own
          # paragraph, with no punctuation beside it, so a tap or a
          # double-click selects exactly the password, on a phone too.
          EmailMessage: >-
            <p>Your new Starkeep account (${input.deploymentName}) is ready. Welcome!</p>
            <p>Sign in with {username} and this temporary password:</p>
            <p style="font-family: monospace; font-size: 18px">{####}</p>
      AutoVerifiedAttributes:
        - email
      UsernameAttributes:
        - email
      Schema:
        - Name: email
          AttributeDataType: String
          Required: true
          Mutable: !If [HasChangeableEmail, true, false]
      EmailConfiguration:
        EmailSendingAccount: COGNITO_DEFAULT
      Policies:
        PasswordPolicy:
          MinimumLength: 8
          RequireUppercase: false
          RequireLowercase: false
          RequireNumbers: false
          RequireSymbols: false
      UserPoolTags:
        starkeep:managed: 'true'
        StackPrefix: !Ref StackPrefix

  # The admin client. People sign in on the managed login page, through the
  # code flow with PKCE, and the page returns to admin-web or the CLI on this
  # computer. Password sign-in needs AWS credentials (ADMIN_USER_PASSWORD_AUTH),
  # which only the e2e harness uses. Refresh tokens last one day, so a copy of
  # the admin session dies within a day even when no tool on this computer
  # notices the twelve hours without use.
  UserPoolClient:
    Type: AWS::Cognito::UserPoolClient
    Properties:
      ClientName: !Sub '\${StackPrefix}-admin'
      UserPoolId: !Ref UserPool
      GenerateSecret: false
      ExplicitAuthFlows:
        - ALLOW_ADMIN_USER_PASSWORD_AUTH
        - ALLOW_REFRESH_TOKEN_AUTH
${oauthYaml}
      TokenValidityUnits:
        RefreshToken: days
      RefreshTokenValidity: 1
      EnableTokenRevocation: true
      PreventUserExistenceErrors: ENABLED

  # The device client. Desktops sign in here on the managed login page and
  # sync with the ID token alone; phones use the mobile-apps client. The
  # callbacks name localhost only, so no remote site receives a code. A local
  # program on a callback port could receive a device token while the page's
  # session cookie lasts, but it could already read device-session.json. The
  # identity pool does NOT trust this client, so a device token reaches no AWS
  # role. Ten-year refresh tokens, since an expired one stops background sync
  # silently; fifteen-minute ID tokens bound how long a disabled or ungrouped
  # user keeps syncing. Public, with revocation on.
  DeviceUserPoolClient:
    Type: AWS::Cognito::UserPoolClient
    Properties:
      ClientName: !Sub '\${StackPrefix}-devices'
      UserPoolId: !Ref UserPool
      GenerateSecret: false
      ExplicitAuthFlows:
        - ALLOW_ADMIN_USER_PASSWORD_AUTH
        - ALLOW_REFRESH_TOKEN_AUTH
${oauthYaml}
      TokenValidityUnits:
        IdToken: minutes
        AccessToken: minutes
        RefreshToken: days
      IdTokenValidity: 15
      AccessTokenValidity: 15
      RefreshTokenValidity: 3650
      EnableTokenRevocation: true
      PreventUserExistenceErrors: ENABLED

  # The managed login page's domain. Cloud apps and mobile apps sign in on it,
  # so no app code ever receives a password. The prefix carries the account
  # id because prefixes are unique per region across every AWS account. The
  # cloud data server install creates the two clients that use the page,
  # because their callbacks name the CloudFront domain, which exists only
  # after that install.
  UserPoolDomain:
    Type: AWS::Cognito::UserPoolDomain
    Properties:
      Domain: !Sub '\${StackPrefix}-\${AWS::AccountId}'
      UserPoolId: !Ref UserPool
      ManagedLoginVersion: 2

  # Managed login shows a page only for a client with a branding style. The
  # first admin signs in before the cloud data server install, so both clients
  # get Cognito's style here; that install replaces it with Starkeep's.
  AdminLoginBranding:
    Type: AWS::Cognito::ManagedLoginBranding
    DependsOn: UserPoolDomain
    Properties:
      UserPoolId: !Ref UserPool
      ClientId: !Ref UserPoolClient
      UseCognitoProvidedValues: true

  DeviceLoginBranding:
    Type: AWS::Cognito::ManagedLoginBranding
    DependsOn: UserPoolDomain
    Properties:
      UserPoolId: !Ref UserPool
      ClientId: !Ref DeviceUserPoolClient
      UseCognitoProvidedValues: true

  # Cognito Identity Pool — exchanges Cognito ID tokens for STS credentials
  IdentityPool:
    Type: AWS::Cognito::IdentityPool
    Properties:
      IdentityPoolName: !Sub '\${StackPrefix}_admin'
      AllowUnauthenticatedIdentities: false
      CognitoIdentityProviders:
        - ClientId: !Ref UserPoolClient
          ProviderName: !Sub 'cognito-idp.\${AWS::Region}.amazonaws.com/\${UserPool}'
          ServerSideTokenCheck: false

  # App Permissions Boundary — applied to every Manager-minted per-app role
  AppPermissionsBoundary:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-app-permissions-boundary'
      Description: >-
        Maximum permissions any Manager-minted per-app role may hold.
        Scopes S3 to the app's own prefix via PrincipalTag, denies all IAM.
      PolicyDocument: ${boundaryPolicyJson}

  # Foundational Permissions Boundary — only for the cloud-data-server role,
  # which provisions the DSQL cluster, files bucket and API Gateway. Wider than
  # the per-app boundary, scoped to \${StackPrefix}-app-cloud-data-server-*.
  AppFoundationalPermissionsBoundary:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-foundational-permissions-boundary'
      Description: >-
        Maximum permissions for foundational app roles (currently just
        cloud-data-server). Permits DSQL cluster admin, S3 bucket admin on
        ${stackPrefix}-{files,billing}-*, Lambda + log-group + apigatewayv2
        + CUR scoped to cloud-data-server, and iam:PassRole own-role-to-lambda.
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
${foundationalBoundaryPolicyYaml}

  # User-Data-Owner Permissions Boundary — only for the Starkeep Drive role,
  # minted at Drive install. It adds read/write across common-data/*, the layer-2
  # hard floor for common-record custody, and nothing else: no Lambda, API
  # Gateway, per-app schema, DSQL cluster admin or IAM mutation. The installer
  # routes only the \`starkeep-drive\` app id here. The description keeps the old
  # prefix, because a new description replaces the policy, and
  # \`starkeep update --bootstrap\` refuses a replacement.
  UserDataOwnerPermissionsBoundary:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-user-data-owner-permissions-boundary'
      Description: >-
        Maximum permissions for the User-Data-Owner (Starkeep Drive) role.
        Permits dsql:DbConnect and S3 read/write/list on ${stackPrefix}-files-*
        under the shared/* prefix only. No Lambda, API Gateway, or IAM mutation.
      PolicyDocument: ${userDataOwnerBoundaryPolicyJson}

  # Admin App Role — federated entry point + admin-app runtime identity
  # NOT under the permissions boundary (it's bootstrap-created).
  AdminAppRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Sub '\${StackPrefix}-app-admin-role'
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Federated: cognito-identity.amazonaws.com
            Action: sts:AssumeRoleWithWebIdentity
            Condition:
              StringEquals:
                'cognito-identity.amazonaws.com:aud': !Ref IdentityPool
              ForAnyValue:StringLike:
                'cognito-identity.amazonaws.com:amr': authenticated
      Policies:
        - PolicyName: StarkeepAdminAppPolicy
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
${adminAppPolicyYaml}
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: starkeep:appId
          Value: admin
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # The role AWS Backup assumes to back up the deployment's DSQL cluster. Its
  # policy reaches only clusters tagged with this prefix, and holds no copy or
  # restore grant. The vault, the plan and its selection live outside the
  # stack: the installer creates them, and teardown-bootstrap.sh removes them.
  BackupRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Sub '\${StackPrefix}-backup-role'
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Service: backup.amazonaws.com
            Action: sts:AssumeRole
            Condition:
              StringEquals:
                'aws:SourceAccount': !Ref AWS::AccountId
      Policies:
        - PolicyName: StarkeepBackupRolePolicy
          PolicyDocument: ${backupRolePolicyJson}

  # The admin's backup grants: start, list and schedule, never restore,
  # delete or copy. A managed policy of its own keeps the admin-app role's
  # inline policy, and its size quota, apart.
  AdminBackupsPolicy:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-admin-backups'
      Roles:
        - !Ref AdminAppRole
      PolicyDocument: ${adminBackupsPolicyJson}

  # Only members of starkeep-admins get AWS credentials. Every other user —
  # a member, or an admin removed from the group — matches no rule, and
  # AmbiguousRoleResolution: Deny refuses them, with no default role to fall
  # back to. Membership in starkeep-users is the data plane's concern, checked
  # by the cloud data server, not here. Roles stays an empty map: Cognito's
  # SetIdentityPoolRoles requires the field and rejects an update that omits it.
  IdentityPoolRoleAttachment:
    Type: AWS::Cognito::IdentityPoolRoleAttachment
    Properties:
      IdentityPoolId: !Ref IdentityPool
      Roles: {}
      RoleMappings:
        userpool:
          IdentityProvider: !Sub '\${UserPool.ProviderName}:\${UserPoolClient}'
          Type: Rules
          AmbiguousRoleResolution: Deny
          RulesConfiguration:
            Rules:
              - Claim: cognito:groups
                MatchType: Contains
                Value: starkeep-admins
                RoleARN: !GetAtt AdminAppRole.Arn

  # The two account groups. An admin is in starkeep-admins; a user whose data
  # syncs is in starkeep-users. An admin may be in either or both.
  AdminsGroup:
    Type: AWS::Cognito::UserPoolGroup
    Properties:
      GroupName: starkeep-admins
      UserPoolId: !Ref UserPool
      Description: Manages users, cloud apps, settings and the deployment.

  UsersGroup:
    Type: AWS::Cognito::UserPoolGroup
    Properties:
      GroupName: starkeep-users
      UserPoolId: !Ref UserPool
      Description: Has a data library that syncs through the cloud.

  # The first admin, in both groups. The operator names the account in the
  # create-stack form, so the pool has an admin from the start, and Cognito
  # emails the invitation above. Every property of a user or an attachment
  # forces a replacement, and clearing AdminEmail removes all three; Retain
  # keeps the account and its memberships either way, since removing an
  # attachment would bypass admin-web's last-admin guard. Admin-web owns the
  # memberships after setup, and teardown removes the account with the pool.
  # A new property here replaces the user everywhere, which fails on the
  # existing email; bootstrap-template.test.ts pins the properties.
  FirstAdmin:
    Type: AWS::Cognito::UserPoolUser
    Condition: HasAdminEmail
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
    Properties:
      UserPoolId: !Ref UserPool
      Username: !Ref AdminEmail
      UserAttributes:
        - Name: email
          Value: !Ref AdminEmail
        - Name: email_verified
          Value: 'true'
      DesiredDeliveryMediums:
        - EMAIL

  FirstAdminInAdmins:
    Type: AWS::Cognito::UserPoolUserToGroupAttachment
    Condition: HasAdminEmail
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
    Properties:
      UserPoolId: !Ref UserPool
      GroupName: !Ref AdminsGroup
      Username: !Ref FirstAdmin

  FirstAdminInUsers:
    Type: AWS::Cognito::UserPoolUserToGroupAttachment
    Condition: HasAdminEmail
    DeletionPolicy: Retain
    UpdateReplacePolicy: Retain
    Properties:
      UserPoolId: !Ref UserPool
      GroupName: !Ref UsersGroup
      Username: !Ref FirstAdmin

  # Manager Role — pure delegation; no data-plane actions
  ManagerRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Sub '\${StackPrefix}-manager-role'
      Description: >-
        Mints and revokes per-app IAM roles within the permissions boundary.
        Cannot read or write user data.
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              AWS: !GetAtt AdminAppRole.Arn
            Action: sts:AssumeRole
      Policies:
        - PolicyName: StarkeepManagerPolicy
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
${managerPolicyYaml}
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # Install-DDL Permissions Boundary — ceiling for the install-ddl-role
  InstallDdlPermissionsBoundary:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-install-ddl-permissions-boundary'
      Description: >-
        Maximum permissions the install-ddl-role may hold. Permits only
        dsql:DbConnectAdmin (used during app install/uninstall DDL) and
        explicitly denies all IAM mutations for defense-in-depth.
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
${installDdlBoundaryPolicyYaml}

  # Install-DDL Role — the only identity that can connect to DSQL as PG admin.
  # No standing permissions; Manager attaches a per-app temp policy around DDL.
  InstallDdlRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Sub '\${StackPrefix}-install-ddl-role'
      Description: >-
        Dedicated role for running app install/uninstall DDL as DSQL PG admin.
        Manager temporarily grants dsql:DbConnectAdmin via an inline policy
        around each install/uninstall; no standing permissions at steady state.
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              AWS: !GetAtt ManagerRole.Arn
            Action: sts:AssumeRole
      PermissionsBoundary: !Ref InstallDdlPermissionsBoundary
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # Install-Infra Permissions Boundary — ceiling for the install-infra-role
  InstallInfraPermissionsBoundary:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: !Sub '\${StackPrefix}-install-infra-permissions-boundary'
      Description: >-
        Maximum permissions the install-infra-role may hold. Permits per-app
        Lambda admin, CloudWatch log-group admin, API Gateway v2
        integration/route admin, Pulumi state bucket access, and PassRole of
        per-app roles to Lambda. Mutating IAM is denied for defense-in-depth.
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
${installInfraBoundaryPolicyYaml}

  # Install-Infra Role — centralized identity that runs per-app Pulumi
  # provisioning. Manager attaches a temp policy scoped to the app being
  # installed, then detaches it. No standing permissions at steady state.
  InstallInfraRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Sub '\${StackPrefix}-install-infra-role'
      Description: >-
        Dedicated role for running per-app compute-stack Pulumi provisioning.
        Manager attaches temp-install-infra-<appId> inline policies for each
        install/uninstall and detaches them after; no standing permissions.
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              AWS: !GetAtt ManagerRole.Arn
            Action: sts:AssumeRole
      PermissionsBoundary: !Ref InstallInfraPermissionsBoundary
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # Pulumi state bucket for per-app stack state
  PulumiStateBucket:
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub '\${StackPrefix}-pulumi-state-\${AWS::AccountId}-\${AWS::Region}'
      VersioningConfiguration:
        Status: Enabled
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # Artifacts bucket — each app's Lambda bundle (apps/<appId>/latest/dist.zip).
  # install-infra uploads it at install and deletes it at uninstall. Never
  # holds user data. The account and region suffix keeps the name globally
  # unique; policies use a \`\${StackPrefix}-artifacts-*\` wildcard for it.
  ArtifactsBucket:
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub '\${StackPrefix}-artifacts-\${AWS::AccountId}-\${AWS::Region}'
      VersioningConfiguration:
        Status: Enabled
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # App assets bucket: web apps' /_immutable/ and /_static/ build output and
  # public sites, which CloudFront serves without Lambda. install-infra writes it. Public by
  # design, never user data, rebuilt from each bundle, so unversioned. The
  # lifecycle rule removes the part of a site upload that failed midway; no
  # upload ever resumes one.
  AppAssetsBucket:
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub '\${StackPrefix}-app-assets-\${AWS::AccountId}-\${AWS::Region}'
      LifecycleConfiguration:
        Rules:
          - Id: abort-incomplete-multipart
            Status: Enabled
            AbortIncompleteMultipartUpload:
              DaysAfterInitiation: 1
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
      OwnershipControls:
        Rules:
          - ObjectOwnership: BucketOwnerEnforced
      Tags:
        - Key: starkeep:managed
          Value: 'true'
        - Key: StackPrefix
          Value: !Ref StackPrefix

  # CloudFront reads the served prefixes only: build output and public sites.
  # ListBucket makes a missing key 404, not 403; no request names the root.
  # Any distribution in this account qualifies.
  AppAssetsBucketPolicy:
    Type: AWS::S3::BucketPolicy
    Properties:
      Bucket: !Ref AppAssetsBucket
      PolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Sid: CloudFrontReadsServedPrefixes
            Effect: Allow
            Principal:
              Service: cloudfront.amazonaws.com
            Action: [s3:GetObject, s3:ListBucket]
            Resource:
              - !Sub 'arn:aws:s3:::\${AppAssetsBucket}'
              - !Sub 'arn:aws:s3:::\${AppAssetsBucket}/apps/*/_immutable/*'
              - !Sub 'arn:aws:s3:::\${AppAssetsBucket}/apps/*/_static/*'
              - !Sub 'arn:aws:s3:::\${AppAssetsBucket}/sites/*'
            Condition:
              StringLike:
                'AWS:SourceArn': !Sub 'arn:aws:cloudfront::\${AWS::AccountId}:distribution/*'

  # The Pulumi passphrase, an SSM SecureString at
  # /\${StackPrefix}/pulumi/passphrase, is NOT created here: AWS::SSM::Parameter
  # cannot make a SecureString. ensurePulumiPassphrase in the admin-installer
  # creates it on the first cloud-data-server install and never overwrites it,
  # since Pulumi state depends on it. scripts/teardown-bootstrap.sh deletes it.

  # The template's version, where an admin's sign-in reads it through Manager.
  BootstrapVersionParameter:
    Type: AWS::SSM::Parameter
    Properties:
      Name: !Sub '${bootstrapVersionParameterName("\${StackPrefix}")}'
      Type: String
      Value: '${input.version}'

  # What the boundaries admit beyond the version, such as push notices
  # (STA-353). The installer reads it through Manager and builds a feature's
  # resources only when the stack names the feature.
  BootstrapCapabilitiesParameter:
    Type: AWS::SSM::Parameter
    Properties:
      Name: !Sub '${bootstrapCapabilitiesParameterName("\${StackPrefix}")}'
      Type: String
      Value: '${BOOTSTRAP_CAPABILITIES.join(",")}'

Outputs:
  UserPoolId:
    Description: Cognito User Pool ID
    Value: !Ref UserPool

  UserPoolClientId:
    Description: Cognito App Client ID
    Value: !Ref UserPoolClient

  DeviceUserPoolClientId:
    Description: Cognito app client that desktops sign in with to sync
    Value: !Ref DeviceUserPoolClient

  CognitoDomain:
    Description: Host name of the managed login page
    Value: !Sub '\${UserPoolDomain}.auth.\${AWS::Region}.amazoncognito.com'

  IdentityPoolId:
    Description: Cognito Identity Pool ID
    Value: !Ref IdentityPool

  AdminAppRoleArn:
    Description: ARN of the admin-app role (federated entry point)
    Value: !GetAtt AdminAppRole.Arn

  ManagerRoleArn:
    Description: ARN of the Manager role (pure-delegation install/uninstall)
    Value: !GetAtt ManagerRole.Arn

  AppPermissionsBoundaryArn:
    Description: ARN of the permissions boundary for Manager-minted per-app roles
    Value: !Ref AppPermissionsBoundary

  AppFoundationalPermissionsBoundaryArn:
    Description: ARN of the wider permissions boundary for foundational app roles (cloud-data-server)
    Value: !Ref AppFoundationalPermissionsBoundary

  UserDataOwnerPermissionsBoundaryArn:
    Description: ARN of the permissions boundary for the User-Data-Owner (Starkeep Drive) role
    Value: !Ref UserDataOwnerPermissionsBoundary

  InstallDdlRoleArn:
    Description: ARN of the install-DDL role (the only identity that can connect to DSQL as PG admin)
    Value: !GetAtt InstallDdlRole.Arn

  InstallInfraRoleArn:
    Description: ARN of the install-infra role (centralized per-app compute provisioning identity)
    Value: !GetAtt InstallInfraRole.Arn

  PulumiStateBucketName:
    Description: S3 bucket for Pulumi per-app stack state
    Value: !Ref PulumiStateBucket

  ArtifactsBucketName:
    Description: S3 bucket holding compiled Lambda bundles per installed app
    Value: !Ref ArtifactsBucket

  Region:
    Description: AWS region where this stack was deployed
    Value: !Ref AWS::Region

  StackPrefix:
    Description: Stack prefix used for all Starkeep resources
    Value: !Ref StackPrefix

  BootstrapVersion:
    Description: Version of this template
    Value: '${input.version}'

`;
}

/**
 * CloudFormation's cap on a template sent inline as `TemplateBody`, which is
 * how the tier-3 suite creates and updates the stack. The template's comments
 * count toward it, so a long new comment can push the template over; keep them
 * concise. `bootstrap-template.test.ts` checks the template fits.
 */
export const MAX_INLINE_TEMPLATE_BYTES = 51_200;

/**
 * The template as code sends it to CloudFormation inline: without its
 * full-line comments, which count toward the inline cap and which
 * CloudFormation discards anyway. The template a person downloads keeps them.
 * Only lines whose first non-space character is `#` go; no YAML value in the
 * template starts a line that way.
 */
export function inlineTemplateBody(template: string): string {
  return template
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/**
 * The parameters of an update: every parameter the live stack has, with the
 * value it holds. A parameter that an update leaves out falls back to the
 * template's default, which would drop the first admin from the stack
 * (`AdminEmail`) or make Cognito refuse the update (`EmailCanChange`).
 */
export function storedStackParameters(
  parameters: readonly { ParameterKey?: string }[] | undefined,
): { ParameterKey: string | undefined; UsePreviousValue: true }[] {
  return (parameters ?? []).map((p) => ({ ParameterKey: p.ParameterKey, UsePreviousValue: true }));
}

export function getCloudFormationCreateStackUrl(
  region: string,
  opts?: { stackName?: string },
): string {
  const base = `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/create/template`;
  const stackName = opts?.stackName;
  return stackName ? `${base}?stackName=${encodeURIComponent(stackName)}` : base;
}

export function getBootstrapStackOutputsUrl(
  region: string,
  stackName = "starkeep-bootstrap",
): string {
  // We can't include the per-stack stackId ARN (it isn't known until the stack
  // is created), so the console can't pin the exact stack. filteringText
  // narrows the stack list to the bootstrap stack on the Outputs tab.
  return `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/outputs?filteringStatus=active&filteringText=${encodeURIComponent(stackName)}&viewNested=true&hideStacks=false`;
}
