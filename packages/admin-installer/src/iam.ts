/**
 * IAM operations for app role lifecycle.
 * All calls run from the Manager session credentials.
 */

import {
  IAMClient,
  CreateRoleCommand,
  DeleteRoleCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolePoliciesCommand,
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  UpdateAssumeRolePolicyCommand,
  EntityAlreadyExistsException,
} from "@aws-sdk/client-iam";
import type { AwsCredentials } from "./session";
import {
  buildRuntimePolicy,
  buildTempInstallInfraPolicy,
  buildTempUninstallInfraPolicy,
  buildTempDomainAddressesPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempInstallDdlPolicy,
  buildTempMoveObjectsPolicy,
  type MoveObjectsWork,
  USER_DATA_OWNER_APP_ID,
  buildAppExecPolicy,
  appExecRoleName,
} from "./temp-policies";
import type { FileAccess } from "@starkeep/admin-manifest";
import {
  APP_GRANTABLE_CATEGORIES,
  typeCategory,
  isGrantableCategory,
} from "@starkeep/protocol-primitives";

/**
 * The session tag the broker sets on each per-app session: the user the
 * request acts for. The per-app boundaries and runtime policies scope every
 * common-data and app-file object to `${aws:PrincipalTag/starkeep:userId}`.
 */
export const SESSION_USER_TAG = "starkeep:userId";

function makeIamClient(creds: AwsCredentials): IAMClient {
  return new IAMClient({
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
  });
}

/**
 * The distinct categories implied by a manifest's fileAccess, for the
 * category-granular S3 IAM ceiling (D3). Drive (fileAccessAll) gets the
 * `common-data/*` ceiling instead (handled in buildRuntimePolicy), but we still
 * pass every grantable category for completeness.
 */
function categoriesOf(fileAccess: FileAccess[]): string[] {
  const set = new Set<string>();
  for (const entry of fileAccess) {
    for (const type of entry.types) {
      const category = typeCategory(type);
      if (isGrantableCategory(category)) set.add(category);
    }
  }
  return [...set];
}

export interface CreateAppRoleInput {
  stackPrefix: string;
  appId: string;
  accountId: string;
  /** Boundary ARN for ordinary per-app roles. */
  permissionsBoundaryArn: string;
  /**
   * Boundary ARN for the foundational app (cloud-data-server). Routed via
   * the magic-string check below so that no caller — third-party manifest or
   * future code path — can request this wider ceiling for any other app.
   */
  foundationalPermissionsBoundaryArn: string;
  /**
   * Boundary ARN for the User-Data-Owner app (Starkeep Drive). Routed via the
   * same magic-string check below so only the `starkeep-drive` app id can claim
   * the cross-cutting `common-data/*` ceiling.
   */
  userDataOwnerPermissionsBoundaryArn: string;
  fileAccess: FileAccess[];
  fileAccessAll: boolean;
  brokerPower: boolean;
  managerCreds: AwsCredentials;
}

/**
 * The single app id permitted to use the foundational permissions boundary.
 * Cloud-data-server provisions the DSQL cluster, files bucket, and shared
 * API Gateway; it is always installed before any other app. Centralizing the
 * choice here (rather than letting callers pass the boundary they want) is
 * what guarantees a third-party app cannot escape the regular per-app
 * boundary even if a future code path forgets to enforce it.
 */
const FOUNDATIONAL_APP_ID = "cloud-data-server";

/**
 * The single app id permitted to use the user-data-owner permissions boundary.
 * Defined in temp-policies.ts (the runtime-policy builder needs it to decide
 * who may read the inventory prefix) and re-exported here, which is where the
 * rest of the installer has always looked for it.
 */
export { USER_DATA_OWNER_APP_ID, appExecRoleName } from "./temp-policies";

/**
 * The local-data-server's built-in file-watcher identity. This is a
 * *local-only* identity and an immutable `origin_app_id` data tag: records the
 * watcher creates are common records that sync to the cloud via the Starkeep
 * Drive channel under Drive's role, carrying `origin_app_id = "local-watcher"`.
 * There is no dedicated cloud write-role for it (the retired `local-data-sync`
 * cloud identity). It is reserved here only so no third-party app can claim the
 * name and impersonate watcher-originated data.
 */
export const LOCAL_WATCHER_APP_ID = "local-watcher";

/**
 * App ids that only built-in installs may claim. Third-party installs are
 * rejected on these so no manifest can impersonate cloud-data-server, Starkeep
 * Drive (the User-Data-Owner), or the local watcher. Built-in install paths opt
 * out of this guard explicitly (see `installApp`'s `allowReservedAppId`).
 * `local-data-sync` is the retired cloud sync identity — kept reserved so the
 * name cannot be reclaimed.
 */
export const RESERVED_APP_IDS: ReadonlySet<string> = new Set([
  FOUNDATIONAL_APP_ID,
  USER_DATA_OWNER_APP_ID,
  LOCAL_WATCHER_APP_ID,
  "local-data-sync",
]);

/**
 * Reject reserved built-in app ids for third-party installs. Format validity
 * is a separate concern (`assertCloudInstallableAppId`).
 */
export function assertNotReservedAppId(appId: string): void {
  if (RESERVED_APP_IDS.has(appId)) {
    throw new Error(
      `appId ${JSON.stringify(appId)} is reserved for a built-in app and cannot be installed by a third-party manifest`,
    );
  }
}

/**
 * Cloud-installable appIds must survive IAM role names, Postgres role names,
 * S3 prefixes, and URL paths without per-component encoding tricks. The
 * regex below is the conservative intersection: lowercase, starts with
 * alnum, no `/`, `@`, `+`, `=`, etc. Mirrored in the cloud handler's
 * `parseAppPath` regex (see cloud-data-server/src/api-handler.ts).
 */
const CLOUD_APP_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function assertCloudInstallableAppId(appId: string): void {
  if (!CLOUD_APP_ID_RE.test(appId)) {
    throw new Error(
      `appId ${JSON.stringify(appId)} is not cloud-installable: must match ${CLOUD_APP_ID_RE}`,
    );
  }
}

/** IAM's cap on one role's inline policies together, whitespace excluded. */
export const ROLE_INLINE_POLICY_QUOTA = 10_240;

/** Every account ID has 12 digits, so a placeholder sizes a policy exactly. */
const ACCOUNT_ID_PLACEHOLDER = "000000000000";

/**
 * The characters the cloud-data-server role's inline policies take during an
 * install that names `customDomains`: the standing runtime and broker-power
 * policies plus the temp-install policy. A domain's record-name condition
 * grows with the domain's length, and a change of domain names two.
 */
export function cloudDataServerInlinePolicySize(
  stackPrefix: string,
  region: string,
  customDomains: readonly string[],
): number {
  const size = (doc: string) => doc.replace(/\s/g, "").length;
  return (
    size(buildRuntimePolicy(stackPrefix, "cloud-data-server", [], false, false)) +
    size(buildBrokerPowerPolicy(stackPrefix, ACCOUNT_ID_PLACEHOLDER)) +
    size(
      buildTempInstallCloudDataServerPolicy(
        stackPrefix,
        ACCOUNT_ID_PLACEHOLDER,
        region,
        customDomains,
      ),
    )
  );
}

/**
 * Whether an install naming `customDomains` keeps the role's inline policies
 * within IAM's quota. Over it, PutRolePolicy refuses the temp policy, so the
 * installer and admin-web's save both check first and name the domain.
 */
export function customDomainPolicyFits(
  stackPrefix: string,
  region: string,
  customDomains: readonly string[],
): boolean {
  return (
    cloudDataServerInlinePolicySize(stackPrefix, region, customDomains) <= ROLE_INLINE_POLICY_QUOTA
  );
}

/**
 * The broker's standing inline policy on the cloud-data-server role. It shares
 * the role's 10,240-character inline-policy quota with the runtime policy and,
 * during an install, the temp-install policy.
 */
export function buildBrokerPowerPolicy(stackPrefix: string, accountId: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        // Two grants in one statement, because the role's inline policies sit
        // at IAM's quota. Each action applies only to its own resource type,
        // so neither reaches the other's resource.
        //
        // - `sts:AssumeRole` on every app role: the data plane's single hop.
        // - `lambda:InvokeFunction` on every app function: the job dispatcher
        //   runs one user's job by invoking the app's own function, and the
        //   broker hands a "run now" to the dispatcher. The role already
        //   holds the delegation signing key, so invoking an app's function
        //   gives it no reach a token it could mint would not.
        // - `iot:Publish` on the deployment's notice topics (STA-353): the
        //   broker tells devices that a library's channel changed. The
        //   foundational boundary admits it only after a bootstrap update.
        Sid: "BrokerAssumeAppRoles",
        Effect: "Allow",
        Action: ["sts:AssumeRole", "lambda:InvokeFunction", "iot:Publish"],
        Resource: [
          `arn:aws:iam::${accountId}:role/${stackPrefix}-app-*`,
          `arn:aws:lambda:*:${accountId}:function:${stackPrefix}-app-*`,
          `arn:aws:iot:*:${accountId}:topic/starkeep/${stackPrefix}/*`,
        ],
      },
      {
        // The broker tags each per-app session with the user the request
        // acts for, and with nothing else: a session tag overrides a role
        // tag of the same key, so a broker free to set `starkeep:appId`
        // could widen one app's session into another app's prefix.
        Sid: "BrokerTagAppSessionsWithUser",
        Effect: "Allow",
        Action: "sts:TagSession",
        Resource: `arn:aws:iam::${accountId}:role/${stackPrefix}-app-*`,
        Condition: {
          "ForAllValues:StringEquals": { "aws:TagKeys": [SESSION_USER_TAG] },
        },
      },
      {
        // Broker reads every per-app HMAC credential so it can verify
        // signatures on /apps/{appId}/* requests. Scoped to the
        // per-stack creds path; no other SSM parameters are reachable.
        //
        // GetParametersByPath lists one user's vault names under
        // app-creds/_vault/<appId>/<userId>/, read without decryption.
        Sid: "BrokerReadAppCreds",
        Effect: "Allow",
        Action: ["ssm:GetParameter", "ssm:GetParametersByPath"],
        Resource: `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/app-creds/*`,
      },
      {
        // The platform's own non-secret parameters: the deployment's
        // settings. Read only; Manager writes them.
        Sid: "BrokerReadPlatformParameters",
        Effect: "Allow",
        Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/platform/*`,
      },
      {
        // A mobile app's attested key, registered once per install of
        // the app on a phone and read on each of its requests. Public
        // keys and ids only, so a plain String parameter.
        //
        // The credential vault, too: a user's secrets for an app's third-party
        // services, one SecureString each, under app-creds/_vault/. One
        // statement for both, because the role's inline policies sit at IAM's
        // quota.
        Sid: "BrokerWriteMobileKeys",
        Effect: "Allow",
        Action: ["ssm:PutParameter", "ssm:DeleteParameter"],
        Resource: [
          `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/platform/mobile-keys/*`,
          `arn:aws:ssm:*:${accountId}:parameter/${stackPrefix}/app-creds/_vault/*`,
        ],
      },
      {
        // SecureString — decrypt via the SSM service key.
        // Encrypt and GenerateDataKey: the vault writes SecureStrings.
        Sid: "BrokerReadAppCredsKmsDecrypt",
        Effect: "Allow",
        Action: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"],
        Resource: "*",
        Condition: {
          StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
        },
      },
    ],
  });
}

type RuntimePolicyInput = Pick<
  CreateAppRoleInput,
  "stackPrefix" | "appId" | "fileAccess" | "fileAccessAll"
>;

/** Write the role's `runtime` policy from the file access its manifest declares. */
async function putRuntimePolicy(iam: IAMClient, input: RuntimePolicyInput): Promise<void> {
  const { stackPrefix, appId, fileAccess, fileAccessAll } = input;
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${stackPrefix}-app-${appId}-role`,
      PolicyName: "runtime",
      PolicyDocument: buildRuntimePolicy(
        stackPrefix,
        appId,
        fileAccessAll ? [...APP_GRANTABLE_CATEGORIES] : categoriesOf(fileAccess),
        fileAccessAll || fileAccess.some((e) => e.access === "readwrite"),
        fileAccessAll,
      ),
    }),
  );
}

/**
 * Write an installed app's `runtime` policy again, so its role grants what this
 * checkout's policies name. False when the app's role no longer exists.
 */
export async function refreshRuntimePolicy(
  input: RuntimePolicyInput & { managerCreds: AwsCredentials },
): Promise<boolean> {
  try {
    await putRuntimePolicy(makeIamClient(input.managerCreds), input);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

export async function createAppRole(input: CreateAppRoleInput): Promise<string> {
  const {
    stackPrefix,
    appId,
    accountId,
    permissionsBoundaryArn,
    foundationalPermissionsBoundaryArn,
    userDataOwnerPermissionsBoundaryArn,
    fileAccess,
    fileAccessAll,
    brokerPower,
    managerCreds,
  } = input;
  const iam = makeIamClient(managerCreds);
  const roleName = `${stackPrefix}-app-${appId}-role`;

  const boundaryArn =
    appId === FOUNDATIONAL_APP_ID
      ? foundationalPermissionsBoundaryArn
      : appId === USER_DATA_OWNER_APP_ID
        ? userDataOwnerPermissionsBoundaryArn
        : permissionsBoundaryArn;

  const assumeRolePolicy = buildAppRoleTrustPolicy(
    stackPrefix,
    accountId,
    appId !== FOUNDATIONAL_APP_ID,
  );
  try {
    await iam.send(
      new CreateRoleCommand({
        RoleName: roleName,
        AssumeRolePolicyDocument: assumeRolePolicy,
        PermissionsBoundary: boundaryArn,
        Tags: [
          { Key: "starkeep:appId", Value: appId },
          { Key: "starkeep:managed", Value: "true" },
        ],
      }),
    );
  } catch (err) {
    if (!(err instanceof EntityAlreadyExistsException)) throw err;
    await iam.send(
      new UpdateAssumeRolePolicyCommand({
        RoleName: roleName,
        PolicyDocument: assumeRolePolicy,
      }),
    );
  }

  await putRuntimePolicy(iam, { stackPrefix, appId, fileAccess, fileAccessAll });

  if (brokerPower) {
    await iam.send(
      new PutRolePolicyCommand({
        RoleName: roleName,
        PolicyName: "broker-power",
        PolicyDocument: buildBrokerPowerPolicy(stackPrefix, accountId),
      }),
    );
  }

  return `arn:aws:iam::${accountId}:role/${roleName}`;
}

/** IAM's id of the app's role as it exists now. */
export async function appRoleId(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<string> {
  const { Role } = await makeIamClient(managerCreds).send(
    new GetRoleCommand({ RoleName: `${stackPrefix}-app-${appId}-role` }),
  );
  if (!Role?.RoleId) throw new Error(`IAM names no id for the role of ${appId}`);
  return Role.RoleId;
}

/**
 * Attach the per-app temp policy to the install-infra-role. install-infra is
 * a centralized role; the policy name is keyed by appId so concurrent installs
 * of different apps cannot clobber each other. Detached after the
 * compute-stack step completes.
 */
export async function attachTempInstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  accountId: string,
  region: string,
  managerCreds: AwsCredentials,
  distributionId?: string,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${stackPrefix}-install-infra-role`,
      PolicyName: `temp-install-infra-${appId}`,
      PolicyDocument: buildTempInstallInfraPolicy(
        stackPrefix,
        appId,
        accountId,
        region,
        distributionId,
      ),
    }),
  );
}

export async function detachTempInstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  try {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: `${stackPrefix}-install-infra-role`,
        PolicyName: `temp-install-infra-${appId}`,
      }),
    );
  } catch (err) {
    // Idempotent teardown: an already-absent policy is success, not failure.
    if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
  }
}

export async function attachTempUninstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  accountId: string,
  region: string,
  managerCreds: AwsCredentials,
  distributionId?: string,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${stackPrefix}-install-infra-role`,
      PolicyName: `temp-uninstall-infra-${appId}`,
      PolicyDocument: buildTempUninstallInfraPolicy(
        stackPrefix,
        appId,
        accountId,
        region,
        distributionId,
      ),
    }),
  );
}

export async function detachTempUninstallInfraPolicy(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  try {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: `${stackPrefix}-install-infra-role`,
        PolicyName: `temp-uninstall-infra-${appId}`,
      }),
    );
  } catch (err) {
    // A run cut off right after its detach finds the policy gone on a repeat.
    if (!isMissing(err)) throw err;
  }
}

export async function attachTempInstallDdlPolicy(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${stackPrefix}-install-ddl-role`,
      PolicyName: `temp-install-ddl-${appId}`,
      PolicyDocument: buildTempInstallDdlPolicy(stackPrefix),
    }),
  );
}

export async function detachTempInstallDdlPolicy(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  try {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: `${stackPrefix}-install-ddl-role`,
        PolicyName: `temp-install-ddl-${appId}`,
      }),
    );
  } catch (err) {
    // A run cut off right after its detach finds the policy gone on a repeat.
    if (!isMissing(err)) throw err;
  }
}

/**
 * Mint (or update) an app's Lambda **execution** role.
 *
 * Distinct from the data role in exactly one way that matters: it can write
 * logs, read its own HMAC credential, and invoke its own siblings, and it can
 * do nothing else. No S3, no DSQL, no `sts:AssumeRole` — so app code that
 * wants user data has to ask the broker for it, over HMAC, and be told no per
 * type.
 *
 * Two limits worth stating rather than leaving implied. Blast radius is
 * unchanged: the data role's grants are not narrowed, so a broker defect still
 * exposes everything rather than only the declared types — narrowing them
 * needs per-type views or a per-app schema projection, since DSQL has no RLS.
 * And the local surface is untouched and unfixable: a local app runs as the
 * user and can open the SQLite file directly. The manifest is binding in the
 * cloud and advisory locally.
 */
export async function createAppExecRole(input: {
  stackPrefix: string;
  appId: string;
  accountId: string;
  permissionsBoundaryArn: string;
  foundationalPermissionsBoundaryArn: string;
  userDataOwnerPermissionsBoundaryArn: string;
  managerCreds: AwsCredentials;
}): Promise<string> {
  const { stackPrefix, appId, accountId, managerCreds } = input;
  const iam = makeIamClient(managerCreds);
  const roleName = appExecRoleName(stackPrefix, appId);

  const boundaryArn =
    appId === FOUNDATIONAL_APP_ID
      ? input.foundationalPermissionsBoundaryArn
      : appId === USER_DATA_OWNER_APP_ID
        ? input.userDataOwnerPermissionsBoundaryArn
        : input.permissionsBoundaryArn;

  // Lambda and nothing else. Stated as the whole principal list rather than as
  // an absence, because the property wanted is "nothing else can assume this".
  const assumeRolePolicy = JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "lambda.amazonaws.com" },
        Action: "sts:AssumeRole",
      },
    ],
  });

  try {
    await iam.send(
      new CreateRoleCommand({
        RoleName: roleName,
        AssumeRolePolicyDocument: assumeRolePolicy,
        PermissionsBoundary: boundaryArn,
        Tags: [
          { Key: "starkeep:appId", Value: appId },
          { Key: "starkeep:managed", Value: "true" },
        ],
      }),
    );
  } catch (err) {
    if (!(err instanceof EntityAlreadyExistsException)) throw err;
    await iam.send(
      new UpdateAssumeRolePolicyCommand({
        RoleName: roleName,
        PolicyDocument: assumeRolePolicy,
      }),
    );
  }

  await iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: "exec",
      PolicyDocument: buildAppExecPolicy(stackPrefix, appId),
    }),
  );

  return `arn:aws:iam::${accountId}:role/${roleName}`;
}

export async function deleteAppRole(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  await iam.send(new DeleteRoleCommand({ RoleName: `${stackPrefix}-app-${appId}-role` }));
}

/**
 * Delete an app's exec role and its inline policy. Mirrors
 * {@link deleteAppRoleWithPolicies}; an uninstall that removed the data role
 * and left this one behind would leave a role able to read the app's HMAC
 * credential after the app was gone.
 */
export async function deleteAppExecRoleWithPolicies(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  await deleteRoleWithPolicies(managerCreds, appExecRoleName(stackPrefix, appId));
}

/**
 * Delete all inline policies from an app role then delete the role itself.
 * `DeleteRole` fails with DeleteConflict when inline policies are present,
 * so we list and remove them first.
 */
export async function deleteAppRoleWithPolicies(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  await deleteRoleWithPolicies(managerCreds, `${stackPrefix}-app-${appId}-role`);
}

/**
 * A role that does not exist counts as deleted: an app that an older version
 * installed may have no exec role, and a failed install may have made neither.
 */
async function deleteRoleWithPolicies(
  managerCreds: AwsCredentials,
  roleName: string,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  try {
    const { PolicyNames = [] } = await iam.send(
      new ListRolePoliciesCommand({ RoleName: roleName }),
    );
    for (const policyName of PolicyNames) {
      await iam.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }));
    }
    await iam.send(new DeleteRoleCommand({ RoleName: roleName }));
  } catch (err) {
    if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
  }
}

/** Returns a canonical, key-sorted JSON string for deterministic comparison. */
function canonicalJson(obj: unknown): string {
  if (Array.isArray(obj)) return `[${obj.map(canonicalJson).join(",")}]`;
  if (obj !== null && typeof obj === "object") {
    const pairs = Object.keys(obj as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((obj as Record<string, unknown>)[k])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(obj);
}

/**
 * Attach the wider temp-install policy used only by the cloud-data-server
 * built-in app's install/update — covers DSQL cluster management, S3 bucket
 * creation, API Gateway management, and the foundational Lambda + log group.
 * `customDomains` adds the custom domain's certificate and record grants, and
 * `sweepCertificates` the uninstall's certificate grants; see
 * buildTempInstallCloudDataServerPolicy.
 *
 * Returns true if PutRolePolicy was actually called (policy was new or changed),
 * false if the existing policy was already identical and the call was skipped.
 * Callers should add an IAM propagation wait when this returns true.
 */
export async function attachTempInstallCloudDataServerPolicy(
  stackPrefix: string,
  accountId: string,
  region: string,
  managerCreds: AwsCredentials,
  customDomains: readonly string[] = [],
  opts: { sweepCertificates?: boolean } = {},
): Promise<boolean> {
  const iam = makeIamClient(managerCreds);
  const roleName = `${stackPrefix}-app-cloud-data-server-role`;
  const policyName = TEMP_INSTALL_CLOUD_DATA_SERVER_POLICY;
  const desiredDocument = buildTempInstallCloudDataServerPolicy(
    stackPrefix,
    accountId,
    region,
    customDomains,
    opts,
  );

  // A move of the stored files or a setup of the consent pages' address that
  // was killed leaves its policy on the role, and the role's quota holds only
  // one of them.
  await removeRolePolicy(iam, stackPrefix, TEMP_MOVE_OBJECTS_POLICY);
  await removeRolePolicy(iam, stackPrefix, TEMP_DOMAIN_ADDRESSES_POLICY);

  // Skip PutRolePolicy if the live policy content is identical to what we'd
  // set. Calling PutRolePolicy — even with the same document — resets IAM's
  // per-service propagation cache (Lambda, CUR, S3, …), forcing a full
  // re-propagation delay on every install attempt. Skipping preserves the
  // already-propagated state from the previous run.
  try {
    const existing = await iam.send(
      new GetRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }),
    );
    if (existing.PolicyDocument) {
      const currentDoc = JSON.parse(decodeURIComponent(existing.PolicyDocument));
      const desiredDoc = JSON.parse(desiredDocument);
      if (canonicalJson(currentDoc) === canonicalJson(desiredDoc)) {
        console.log(
          "temp-install-cloud-data-server policy unchanged; skipping PutRolePolicy (preserves IAM propagation)",
        );
        return false;
      }
    }
  } catch {
    // Policy doesn't exist yet or GetRolePolicy failed — fall through to PutRolePolicy.
  }

  await iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: policyName,
      PolicyDocument: desiredDocument,
    }),
  );
  return true;
}

export async function detachTempInstallCloudDataServerPolicy(
  stackPrefix: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  await iam.send(
    new DeleteRolePolicyCommand({
      RoleName: `${stackPrefix}-app-cloud-data-server-role`,
      PolicyName: "temp-install-cloud-data-server",
    }),
  );
}

const TEMP_INSTALL_CLOUD_DATA_SERVER_POLICY = "temp-install-cloud-data-server";
const TEMP_MOVE_OBJECTS_POLICY = "temp-move-objects-cloud-data-server";
const TEMP_DOMAIN_ADDRESSES_POLICY = "temp-domain-addresses";

/**
 * Give the cloud-data-server role one operation's grants on the old layout's
 * objects ({@link buildTempMoveObjectsPolicy}). The caller detaches them on
 * every path, and opens its sessions with `MOVE_OBJECTS_SESSION`.
 */
export async function attachTempMoveObjectsPolicy(
  stackPrefix: string,
  filesBucket: string,
  work: MoveObjectsWork,
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  // A failed install keeps its policy on the role, as does a killed setup of
  // the consent pages' address, and the role's quota holds only one of them.
  // The next install attaches its policy again.
  await removeRolePolicy(iam, stackPrefix, TEMP_INSTALL_CLOUD_DATA_SERVER_POLICY);
  await removeRolePolicy(iam, stackPrefix, TEMP_DOMAIN_ADDRESSES_POLICY);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${stackPrefix}-app-cloud-data-server-role`,
      PolicyName: TEMP_MOVE_OBJECTS_POLICY,
      PolicyDocument: buildTempMoveObjectsPolicy(filesBucket, work),
    }),
  );
}

export async function detachTempMoveObjectsPolicy(
  stackPrefix: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  await removeRolePolicy(makeIamClient(managerCreds), stackPrefix, TEMP_MOVE_OBJECTS_POLICY);
}

/**
 * Give the cloud-data-server role its grants on the consent pages' addresses
 * ({@link buildTempDomainAddressesPolicy}). The caller detaches them on every
 * path.
 */
export async function attachTempDomainAddressesPolicy(
  opts: {
    stackPrefix: string;
    accountId: string;
    region: string;
    hosts: readonly string[];
    /** The pool whose own address the run may create and delete. */
    userPoolId?: string;
  },
  managerCreds: AwsCredentials,
): Promise<void> {
  const iam = makeIamClient(managerCreds);
  // The role's quota holds this policy or a failed install's, not both.
  await removeRolePolicy(iam, opts.stackPrefix, TEMP_INSTALL_CLOUD_DATA_SERVER_POLICY);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: `${opts.stackPrefix}-app-cloud-data-server-role`,
      PolicyName: TEMP_DOMAIN_ADDRESSES_POLICY,
      PolicyDocument: buildTempDomainAddressesPolicy(
        opts.stackPrefix,
        opts.accountId,
        opts.region,
        opts.hosts,
        opts.userPoolId,
      ),
    }),
  );
}

export async function detachTempDomainAddressesPolicy(
  stackPrefix: string,
  managerCreds: AwsCredentials,
): Promise<void> {
  await removeRolePolicy(makeIamClient(managerCreds), stackPrefix, TEMP_DOMAIN_ADDRESSES_POLICY);
}

const isMissing = (err: unknown) => (err as { name?: string })?.name === "NoSuchEntityException";

/** Remove an inline policy from the cloud data server's role, if the role has it. */
async function removeRolePolicy(
  iam: IAMClient,
  stackPrefix: string,
  policyName: string,
): Promise<void> {
  try {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: `${stackPrefix}-app-cloud-data-server-role`,
        PolicyName: policyName,
      }),
    );
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
}

/**
 * Re-apply the standard trust policy to an existing app role.
 *
 * Trust policies pin the principal to the role's unique RoleId at the moment
 * they're set, not by ARN. If the manager role is ever deleted + recreated
 * (e.g. bootstrap stack rebuilt), its RoleId changes and any app role's
 * trust policy is left pointing at the dead RoleId — assume-role denies.
 *
 * Calling this idempotently on every install re-resolves the manager-role
 * ARN to its current RoleId, healing that drift. Cheap and safe to do
 * regardless.
 */
/**
 * Build the standard per-app **data** role trust policy. Trusted principals:
 *   1. Manager role — so install/uninstall orchestration can assume the role
 *      for data-plane setup (S3 .keep marker, sync attribution).
 *   2. Cloud-data-server role — so the CDS broker can single-hop assume per-app
 *      roles for runtime data brokering (replaces the older Lambda→Manager→app
 *      double-hop; see G9a).
 *   3. lambda.amazonaws.com — for the cloud-data-server's own role only.
 *
 * `lambda.amazonaws.com` used to be a third principal, so an app's own
 * handlers ran as this role. That made the manifest non-binding on the app
 * that wrote it: the role holds `s3:GetObject` on `common-data/<category>/*` and
 * `dsql:DbConnect`, so app code could read every record row of every type and
 * fetch any blob in a granted category directly — bypassing the broker, the
 * HMAC scheme, and every grant check the broker performs. App handlers now run
 * as `${stackPrefix}-app-<appId>-exec-role` instead (see createAppExecRole),
 * and this role is reachable only by the principals below.
 *
 * The cloud-data-server keeps the Lambda principal, and that is not an
 * exception to the rule so much as the rule pointing the other way: the broker
 * *is* the thing the grants exist for. Its Lambda has to run as the identity
 * that holds them, and there is no app code inside it to confine — it is the
 * confinement.
 *
 * `includeCloudDataServerPrincipal` controls whether (2) is emitted. It must
 * be false when minting the cloud-data-server role itself (the role does not
 * yet exist, and AWS rejects Principal AWS ARNs that don't resolve). For
 * every other app it should be true — so the same flag, inverted, is what says
 * "this is the broker" for the Lambda principal above.
 */
export function buildAppRoleTrustPolicy(
  stackPrefix: string,
  accountId: string,
  includeCloudDataServerPrincipal: boolean,
): string {
  const isCloudDataServer = !includeCloudDataServerPrincipal;
  const statements: object[] = [
    ...(isCloudDataServer
      ? [
          {
            Effect: "Allow",
            Principal: { Service: "lambda.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ]
      : []),
    {
      Effect: "Allow",
      Principal: {
        AWS: `arn:aws:iam::${accountId}:role/${stackPrefix}-manager-role`,
      },
      Action: "sts:AssumeRole",
    },
  ];
  if (includeCloudDataServerPrincipal) {
    const broker = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-cloud-data-server-role`;
    statements.push(
      {
        Effect: "Allow",
        Principal: { AWS: broker },
        Action: "sts:AssumeRole",
      },
      {
        // The broker names the user each session acts for, and only that:
        // the role's `starkeep:appId` tag cannot be overridden by a session
        // tag the broker sets. See the per-app boundaries.
        Effect: "Allow",
        Principal: { AWS: broker },
        Action: "sts:TagSession",
        Condition: {
          "ForAllValues:StringEquals": { "aws:TagKeys": [SESSION_USER_TAG] },
        },
      },
    );
  }
  return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

/** True if the app role exists in IAM. */
export async function appRoleExists(
  stackPrefix: string,
  appId: string,
  managerCreds: AwsCredentials,
): Promise<boolean> {
  const iam = makeIamClient(managerCreds);
  try {
    await iam.send(new GetRoleCommand({ RoleName: `${stackPrefix}-app-${appId}-role` }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === "NoSuchEntityException") return false;
    throw err;
  }
}
