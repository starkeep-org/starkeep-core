/**
 * Per-app HMAC credential provisioning in SSM Parameter Store.
 *
 * Path: `/${stackPrefix}/app-creds/${appId}` (SecureString).
 * Value (JSON): `{ appId, hmacSecret }`.
 *
 * Cloud install creates the secret here, once. Two parties use it: the app's
 * own Lambdas sign with it, and the cloud-data-server verifier checks against
 * it. Nothing on the operator's machine signs cloud requests with it — the
 * desktop's sync supervisor presents the device token instead (2b2cb94a) — so
 * the local registry's secret (`installLocal`) is a separate key that pairs
 * local apps with the local-data-server, and the two never need to agree.
 *
 * Bootstrap teardown (`scripts/teardown-bootstrap.sh`) walks
 * `/${stackPrefix}/app-creds/*` and deletes any parameters left over from
 * apps that did not run uninstall.
 */

import { randomBytes } from "node:crypto";
import {
  SSMClient,
  GetParameterCommand,
  ParameterNotFound,
  ParameterAlreadyExists,
  PutParameterCommand,
  DeleteParameterCommand,
  DescribeParametersCommand,
} from "@aws-sdk/client-ssm";
import {
  checkDeploymentSettings,
  serializeDeploymentSettings,
  withDeploymentSettingsChange,
  type DeploymentSettings,
} from "@starkeep/protocol-primitives";

import type { AwsCredentials } from "./session";

/** Re-exported so a consumer of this subpath needs only this one import. */
export type { AwsCredentials };

export function appCredsParameterName(stackPrefix: string, appId: string): string {
  return `/${stackPrefix}/app-creds/${appId}`;
}

/**
 * Name of the CloudFront URL-signing SecureString. The leading underscore keeps
 * it out of the real-appId keyspace (real appIds start alphanumeric), so it can
 * never collide with a per-app HMAC secret at `app-creds/<appId>`, while still
 * sitting under `app-creds/*` so it rides the CDS Lambda's existing read grant
 * and the teardown script's `app-creds/*` sweep. MUST match the constant of the
 * same shape in cloud-data-server-program.ts (the Lambda reads this name).
 */
export function cloudFrontSigningParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/app-creds/_cloudfront-signing`;
}

/**
 * The SSM prefix for the platform's own non-secret parameters: the
 * deployment's settings.
 *
 * A prefix of its own, rather than a reserved name under `app-creds/*`, so that
 * Manager can read the settings without any read on the app secrets. Manager
 * writes app secrets but never reads them, and admin-web's settings editor
 * needs a read. One prefix keeps the cloud data server's runtime grant and the
 * foundational boundary to a single resource each.
 */
export function platformParameterPrefix(stackPrefix: string): string {
  return `/${stackPrefix}/platform`;
}

/** Name of the deployment's settings document. See `settings/deployment-settings.ts`. */
export function deploymentSettingsParameterName(stackPrefix: string): string {
  return `${platformParameterPrefix(stackPrefix)}/deployment-settings`;
}

/**
 * The deployment's settings document as SSM holds it, parsed but not checked,
 * or null when none is set.
 */
export async function getDeploymentSettingsParameter(opts: {
  stackPrefix: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<unknown> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  try {
    const result = await ssm.send(
      new GetParameterCommand({ Name: deploymentSettingsParameterName(opts.stackPrefix) }),
    );
    const raw = result.Parameter?.Value;
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch (err) {
    if (err instanceof ParameterNotFound) return null;
    throw err;
  }
}

/**
 * Write the deployment's settings document. The caller checks it first.
 *
 * `onlyIfAbsent` writes nothing over an existing document, and answers whether
 * it wrote: cloud setup seeds the parameter from a machine's local values once,
 * and a second machine's setup must not overwrite what the operator chose since.
 */
export async function putDeploymentSettingsParameter(opts: {
  stackPrefix: string;
  document: string;
  region: string;
  awsCreds: AwsCredentials;
  onlyIfAbsent?: boolean;
}): Promise<boolean> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  try {
    await ssm.send(
      new PutParameterCommand({
        Name: deploymentSettingsParameterName(opts.stackPrefix),
        Type: "String",
        Value: opts.document,
        Overwrite: !opts.onlyIfAbsent,
        Description: "Starkeep deployment settings. Written by admin-web through Manager.",
      }),
    );
    return true;
  } catch (err) {
    if (opts.onlyIfAbsent && err instanceof ParameterAlreadyExists) return false;
    throw err;
  }
}

export type DeploymentSettingsChange =
  | { readonly ok: true; readonly settings: DeploymentSettings }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * Apply one change to the deployment's settings in SSM: read the document,
 * merge the change so a field it leaves out keeps its value, check the result,
 * and write it. A stored document that does not check out is replaced by the
 * change alone, because no field of it can be trusted.
 */
export async function changeDeploymentSettingsParameter(opts: {
  stackPrefix: string;
  change: unknown;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<DeploymentSettingsChange> {
  const requested = checkDeploymentSettings(opts.change);
  if (!requested.ok) return { ok: false, problems: requested.problems };
  const stored = await getDeploymentSettingsParameter(opts);
  const current = stored === null ? null : checkDeploymentSettings(stored);
  const base = current?.ok ? current.settings : {};
  const next = withDeploymentSettingsChange(base, requested.settings);
  const checked = checkDeploymentSettings(next);
  if (!checked.ok) return { ok: false, problems: checked.problems };
  await putDeploymentSettingsParameter({ ...opts, document: serializeDeploymentSettings(next) });
  return { ok: true, settings: next };
}

function makeSsmClient(region: string, creds: AwsCredentials): SSMClient {
  return new SSMClient({
    region,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
  });
}

/**
 * Create the app's HMAC secret in its SSM SecureString, unless one is already
 * there. Returns whether this call created it.
 *
 * Create-only, deliberately. A reinstall must not rotate the key: the app's
 * warm Lambdas cache the secret they read, and so does the verifier, for up to
 * five minutes, so a new value would 401 every signed request in that window.
 * And the manager role lacks GetParameter on app-creds (it never reads the
 * secret), so "already there" can only be learned from the create failing with
 * ParameterAlreadyExists. The create carries the tags, which fires the implicit
 * ssm:AddTagsToResource check the manager role is granted (see manager-policy
 * ManagerManageAppCreds).
 *
 * The secret is minted here and goes straight to SSM, so no caller ever holds
 * it.
 */
export async function ensureAppCredsParameter(opts: {
  stackPrefix: string;
  appId: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<boolean> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  const hmacSecret = randomBytes(32).toString("hex");
  try {
    await ssm.send(
      new PutParameterCommand({
        Name: appCredsParameterName(opts.stackPrefix, opts.appId),
        Type: "SecureString",
        Value: JSON.stringify({ appId: opts.appId, hmacSecret }),
        Description: `Per-app HMAC credential for ${opts.appId}. Created by admin-installer.`,
        Tags: [
          { Key: "starkeep:appId", Value: opts.appId },
          { Key: "starkeep:managed", Value: "true" },
        ],
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof ParameterAlreadyExists) return false;
    throw err;
  }
}

/**
 * Write the CloudFront URL-signing config (Part B) to its SecureString, under
 * Manager creds. Create-then-overwrite, because SSM forbids Tags together with
 * Overwrite in one PutParameter and Manager has no GetParameter on this prefix
 * to check existence first: create with Tags and no Overwrite; on
 * ParameterAlreadyExists, re-put the value with Overwrite and no Tags. The signing material is generated by the CDS
 * Pulumi stack and exported as stack outputs — this keeps the write off the
 * CDS role (which is read-only on SSM) and on Manager, which already holds
 * PutParameter + KMS-encrypt on `app-creds/*` (see manager-policy
 * ManagerManageAppCreds), so no IAM change is needed.
 */
export async function putCloudFrontSigningParameter(opts: {
  stackPrefix: string;
  keyPairId: string;
  /** The canonical host: the custom domain when one is attached. */
  domain: string;
  /**
   * Every host the distribution answers on. The broker keeps a visit's sign-in
   * and signed URLs on the host the visit used, when that host is listed here.
   */
  hosts: readonly string[];
  privateKey: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<string> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  const name = cloudFrontSigningParameterName(opts.stackPrefix);
  // Shape MUST match CloudFrontSigningConfig in the cloud-data-server handler.
  const value = JSON.stringify({
    keyPairId: opts.keyPairId,
    domain: opts.domain,
    hosts: opts.hosts,
    privateKey: opts.privateKey,
  });
  const description =
    "CloudFront shared-file URL-signing config (keyPairId/domain/privateKey). " +
    "Created by admin-installer.";
  try {
    await ssm.send(
      new PutParameterCommand({
        Name: name,
        Type: "SecureString",
        Value: value,
        Description: description,
        Tags: [
          { Key: "starkeep:appId", Value: "cloud-data-server" },
          { Key: "starkeep:managed", Value: "true" },
        ],
      }),
    );
  } catch (err) {
    if (!(err instanceof ParameterAlreadyExists)) throw err;
    await ssm.send(
      new PutParameterCommand({
        Name: name,
        Type: "SecureString",
        Value: value,
        Overwrite: true,
        Description: description,
      }),
    );
  }
  return name;
}

/** Where the delegation signing key lives. MUST match DELEGATION_SIGNING_PARAM in the CDS program. */
export function delegationSigningParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/app-creds/_delegation-signing`;
}

/**
 * Write the delegation signing key as a SecureString, under Manager creds,
 * as {@link putCloudFrontSigningParameter} does for the CloudFront key. The
 * CDS stack makes the key and exports it; the broker reads it to sign
 * delegation tokens and to seal the Cognito refresh token each delegation
 * keeps. Idempotent.
 */
export async function putDelegationSigningParameter(opts: {
  stackPrefix: string;
  privateKeyPem: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<string> {
  const name = delegationSigningParameterName(opts.stackPrefix);
  // Shape MUST match loadDelegationSigningKey in the cloud-data-server handler.
  await putPlatformSecureString({
    ...opts,
    name,
    value: JSON.stringify({ privateKeyPem: opts.privateKeyPem }),
    description: "Delegation token signing key for outside clients. Created by admin-installer.",
  });
  return name;
}

/**
 * Name of the SecureString that holds CloudFront's origin secret (STA-95 PR
 * 6): the value CloudFront adds to every request it forwards to the gateway.
 * install-infra reads it to give an app's own distribution the same origin
 * header as the platform distribution. Under `app-creds/*`, like the signing
 * keys, so Manager's existing grant writes it and teardown's sweep deletes it.
 */
export function cloudFrontOriginParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/app-creds/_cloudfront-origin`;
}

/**
 * Write CloudFront's origin secret, as the cloud data server stack exports
 * it, under Manager at each cloud data server install. Idempotent.
 */
export async function putCloudFrontOriginParameter(opts: {
  stackPrefix: string;
  originSecret: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<string> {
  const name = cloudFrontOriginParameterName(opts.stackPrefix);
  await putPlatformSecureString({
    ...opts,
    name,
    value: JSON.stringify({ originSecret: opts.originSecret }),
    description:
      "CloudFront's origin secret, for apps' own distributions. Created by admin-installer.",
  });
  return name;
}

/**
 * Read CloudFront's origin secret, or null when no cloud data server install
 * has written it yet.
 */
export async function getCloudFrontOriginParameter(opts: {
  stackPrefix: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<string | null> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  try {
    const result = await ssm.send(
      new GetParameterCommand({
        Name: cloudFrontOriginParameterName(opts.stackPrefix),
        WithDecryption: true,
      }),
    );
    const raw = result.Parameter?.Value;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { originSecret?: string };
    return parsed.originSecret || null;
  } catch (err) {
    if (err instanceof ParameterNotFound) return null;
    throw err;
  }
}

/** Create a cloud-data-server SecureString, or overwrite it when it exists. */
async function putPlatformSecureString(opts: {
  name: string;
  value: string;
  description: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<void> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  try {
    await ssm.send(
      new PutParameterCommand({
        Name: opts.name,
        Type: "SecureString",
        Value: opts.value,
        Description: opts.description,
        Tags: [
          { Key: "starkeep:appId", Value: "cloud-data-server" },
          { Key: "starkeep:managed", Value: "true" },
        ],
      }),
    );
  } catch (err) {
    if (!(err instanceof ParameterAlreadyExists)) throw err;
    await ssm.send(
      new PutParameterCommand({
        Name: opts.name,
        Type: "SecureString",
        Value: opts.value,
        Overwrite: true,
        Description: opts.description,
      }),
    );
  }
}

/**
 * Delete the SecureStrings the cloud-data-server install writes outside
 * Pulumi: the CloudFront URL-signing key, the delegation signing key and
 * CloudFront's origin secret. Idempotent. The uninstall calls it, as the teardown script does,
 * because nothing either key signs outlives the deployment.
 */
export async function deleteSigningParameters(opts: {
  stackPrefix: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<void> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  for (const name of [
    cloudFrontSigningParameterName(opts.stackPrefix),
    delegationSigningParameterName(opts.stackPrefix),
    cloudFrontOriginParameterName(opts.stackPrefix),
  ]) {
    try {
      await ssm.send(new DeleteParameterCommand({ Name: name }));
    } catch (err) {
      if (!(err instanceof ParameterNotFound)) throw err;
    }
  }
}

/** Fetch and parse the JSON-encoded SecureString. Returns null if absent. */
export async function getAppCredsParameter(opts: {
  stackPrefix: string;
  appId: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<{ appId: string; hmacSecret: string } | null> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  const name = appCredsParameterName(opts.stackPrefix, opts.appId);
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const raw = result.Parameter?.Value;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { appId?: string; hmacSecret?: string };
    if (!parsed.appId || !parsed.hmacSecret) return null;
    return { appId: parsed.appId, hmacSecret: parsed.hmacSecret };
  } catch (err) {
    if (err instanceof ParameterNotFound) return null;
    throw err;
  }
}

/** Idempotent delete — swallows ParameterNotFound. */
export async function deleteAppCredsParameter(opts: {
  stackPrefix: string;
  appId: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<void> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  const name = appCredsParameterName(opts.stackPrefix, opts.appId);
  try {
    await ssm.send(new DeleteParameterCommand({ Name: name }));
  } catch (err) {
    if (err instanceof ParameterNotFound) return;
    throw err;
  }
}

/** The path that holds every user's vault secrets for one app, with no trailing slash. */
export function appVaultPath(stackPrefix: string, appId: string): string {
  return `/${stackPrefix}/app-creds/_vault/${appId}`;
}

/**
 * Delete every user's vault secrets for one app, as Manager. Manager may list
 * parameter names and delete under `app-creds/`, but never read a value, so
 * the sweep learns names alone. Idempotent: a rerun finds whatever an earlier
 * run left. Returns how many secrets it deleted.
 */
export async function deleteAppVault(opts: {
  stackPrefix: string;
  appId: string;
  region: string;
  awsCreds: AwsCredentials;
}): Promise<number> {
  const ssm = makeSsmClient(opts.region, opts.awsCreds);
  const path = appVaultPath(opts.stackPrefix, opts.appId);
  let deleted = 0;
  let nextToken: string | undefined;
  do {
    const page = await ssm.send(
      new DescribeParametersCommand({
        ParameterFilters: [{ Key: "Path", Option: "Recursive", Values: [path] }],
        MaxResults: 50,
        ...(nextToken ? { NextToken: nextToken } : {}),
      }),
    );
    for (const p of page.Parameters ?? []) {
      // Only this app's vault, whatever the filter answered.
      if (!p.Name?.startsWith(`${path}/`)) continue;
      try {
        await ssm.send(new DeleteParameterCommand({ Name: p.Name }));
        deleted += 1;
      } catch (err) {
        if (!(err instanceof ParameterNotFound)) throw err;
      }
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return deleted;
}
