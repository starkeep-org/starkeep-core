/**
 * An app's own CloudFront distribution on a deployment without a custom
 * domain (STA-95 PR 6). The design lives in
 * ~/projects/starkeep/plan-sta-95-pr6-own-distributions-2026-12-03.md, the
 * Pulumi program in builtin-programs/own-distribution-program.ts, and the edge
 * rules in builtin-programs/edge-functions.ts.
 *
 * Each app's distribution lives in its own Pulumi stack,
 * `<prefix>-address-<appId>`, apart from the app's compute stack, so a move
 * between addresses deploys no compute and the platform's sync can ensure
 * every app's distribution at once. install-infra runs the stack under
 * `temp-own-distribution-<holder>`, whose tag conditions keep every other
 * distribution out of reach.
 *
 * CloudFront takes minutes to deploy a new distribution. `ensure` returns as
 * soon as CloudFront accepted the configuration, so the caller can deploy the
 * compute stack meanwhile, and `waitOwnDistributions` then polls until every
 * named distribution is deployed, with a progress line every 30 seconds.
 */
import { CloudFrontClient, GetDistributionCommand } from "@aws-sdk/client-cloudfront";
import { DeleteRolePolicyCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { getCloudFrontOriginParameter } from "./app-creds";
import { buildOwnDistributionProgram } from "./builtin-programs/own-distribution-program";
import { pulumiDestroyInline, pulumiUpInline } from "./compute-stack";
import { isAccessDeniedError, retryOnAccessDenied } from "./retry-on-access-denied";
import type { AwsCredentials } from "./session";
import { buildTempOwnDistributionPolicy } from "./temp-policies";

/**
 * What every own distribution takes from the cloud data server stack. The
 * installer keeps it in the cloud config beside `ownAddressStoreArn`; a
 * config written before PR 6 lacks it, and then gives no app an own
 * distribution.
 */
export interface OwnDistributionParts {
  /** The `<prefix>-own-address-router` function, published. */
  routerArn: string;
  /** The origin access control that signs the platform's S3 origin requests. */
  oacId: string;
  /** The platform's frame header policy (ACCESS-247). */
  frameOptionsPolicyId: string;
}

/** Where an address stack runs, from the cloud config. */
export interface OwnDistributionTarget {
  stackPrefix: string;
  region: string;
  accountId: string;
  pulumiStateBucket: string;
  /** The gateway's stage URL; its host is the distribution's gateway origin. */
  apiGatewayUrl: string;
  parts: OwnDistributionParts;
}

/** A distribution CloudFront accepted, deployed or not. */
export interface OwnDistribution {
  /** `d<id>.cloudfront.net`. */
  host: string;
  distributionId: string;
}

export type Progress = (message: string) => void;

export function ownDistributionStackName(stackPrefix: string, appId: string): string {
  return `${stackPrefix}-address-${appId}`;
}

/** Address stacks share the apps' Pulumi project. */
export function ownDistributionProjectName(stackPrefix: string): string {
  return `${stackPrefix}-apps`;
}

/** The temp policy's name on install-infra: an app id, or `platform`. */
export function ownDistributionPolicyName(holder: string): string {
  return `temp-own-distribution-${holder}`;
}

/**
 * A bootstrap stack from before PR 6: install-infra's permissions boundary
 * grants no CloudFront distribution power (APP-LIFE-308).
 */
export class OwnDistributionBootstrapError extends Error {
  constructor() {
    super(
      "This deployment's bootstrap stack predates own cloudfront.net addresses. " +
        "Update the bootstrap first: `starkeep update --bootstrap`.",
    );
    this.name = "OwnDistributionBootstrapError";
  }
}

/** CloudFront did not finish deploying within the wait (APP-LIFE-309). */
export class OwnDistributionTimeoutError extends Error {
  constructor(readonly appIds: string[]) {
    super(
      `CloudFront did not finish deploying the own address of ${appIds.join(", ")} in time. ` +
        "Run the install again to finish the move.",
    );
    this.name = "OwnDistributionTimeoutError";
  }
}

/** True when a permissions boundary, not a missing temp grant, refused the call. */
export function isBoundaryRefusal(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /no permissions boundary allows/i.test(message);
}

/**
 * Retry while a fresh temp policy propagates, and turn a boundary refusal into
 * the bootstrap message at once: a boundary never starts allowing a call.
 */
async function whilePropagating<T>(
  label: string,
  fn: () => Promise<T>,
  opts?: { maxAttempts?: number; maxDelayMs?: number },
): Promise<T> {
  return retryOnAccessDenied(
    label,
    async () => {
      try {
        return await fn();
      } catch (err) {
        if (isBoundaryRefusal(err)) throw new OwnDistributionBootstrapError();
        throw err;
      }
    },
    opts,
  );
}

/**
 * Create or update `appId`'s address stack under install-infra's credentials,
 * and return the distribution. CloudFront deploys it afterwards; see
 * `waitOwnDistributions`. Throws `OwnDistributionBootstrapError` before any
 * distribution exists when the bootstrap predates PR 6.
 */
export async function ensureOwnDistribution(
  target: OwnDistributionTarget,
  appId: string,
  infraCreds: AwsCredentials,
): Promise<OwnDistribution> {
  const originSecret = await whilePropagating(
    "ssm:GetParameter app-creds/_cloudfront-origin",
    () =>
      getCloudFrontOriginParameter({
        stackPrefix: target.stackPrefix,
        region: target.region,
        awsCreds: infraCreds,
      }),
    { maxAttempts: 45 },
  );
  if (!originSecret) {
    throw new Error(
      "The cloud data server predates own cloudfront.net addresses. " +
        "Update the platform first: `starkeep update --platform`.",
    );
  }
  // CloudFront's grants propagate apart from the state bucket and the
  // passphrase, which pulumiUpInline probes itself. A replayed `up` is
  // idempotent.
  const outputs = await whilePropagating(
    `pulumi up ${ownDistributionStackName(target.stackPrefix, appId)}`,
    () =>
      pulumiUpInline({
        stackName: ownDistributionStackName(target.stackPrefix, appId),
        projectName: ownDistributionProjectName(target.stackPrefix),
        program: buildOwnDistributionProgram({
          stackPrefix: target.stackPrefix,
          appId,
          region: target.region,
          accountId: target.accountId,
          parts: target.parts,
          gatewayHost: new URL(target.apiGatewayUrl).host,
          originSecret,
        }),
        pulumiStateBucket: target.pulumiStateBucket,
        region: target.region,
        stackPrefix: target.stackPrefix,
        awsCreds: infraCreds,
      }),
    { maxAttempts: 8, maxDelayMs: 30_000 },
  );
  return { host: String(outputs.host), distributionId: String(outputs.distributionId) };
}

/** "45 s", "2 min", "1 min 30 s". */
export function formatWait(ms: number): string {
  const total = Math.round(ms / 1000);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  if (min === 0) return `${sec} s`;
  return sec === 0 ? `${min} min` : `${min} min ${sec} s`;
}

/** The progress line for a distribution CloudFront is still deploying (APP-LIFE-290). */
export function waitLine(appId: string, elapsedMs: number): string {
  return `Waiting for CloudFront to deploy ${appId}'s own address (${formatWait(elapsedMs)}; about 3 min)`;
}

/** The progress line while an address stack's destroy runs (APP-LIFE-296). */
export function removeLine(appId: string, elapsedMs: number): string {
  return `Removing ${appId}'s own address from CloudFront (${formatWait(elapsedMs)}; about 4 min)`;
}

export interface WaitOptions {
  creds: AwsCredentials;
  onProgress: Progress;
  /** 25 minutes (APP-LIFE-309). */
  timeoutMs?: number;
  pollMs?: number;
  progressMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Tests answer GetDistribution without the network. */
  client?: Pick<CloudFrontClient, "send">;
}

export const OWN_DISTRIBUTION_WAIT_MS = 25 * 60_000;

/**
 * Poll until CloudFront deployed every named distribution, with one progress
 * line per app every 30 seconds. Throws `OwnDistributionTimeoutError` naming
 * the apps still deploying after the timeout.
 */
export async function waitOwnDistributions(
  items: readonly { appId: string; distributionId: string }[],
  opts: WaitOptions,
): Promise<void> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? OWN_DISTRIBUTION_WAIT_MS;
  const pollMs = opts.pollMs ?? 15_000;
  const progressMs = opts.progressMs ?? 30_000;
  const client =
    opts.client ?? new CloudFrontClient({ region: "us-east-1", credentials: opts.creds });
  const start = now();
  let lastProgress = start;
  let pending = [...items];
  for (;;) {
    const still: typeof pending = [];
    for (const item of pending) {
      try {
        const got = await client.send(new GetDistributionCommand({ Id: item.distributionId }));
        if (got.Distribution?.Status !== "Deployed") still.push(item);
      } catch (err) {
        if (isBoundaryRefusal(err)) throw new OwnDistributionBootstrapError();
        // A fresh temp grant may not reach CloudFront yet.
        if (!isAccessDeniedError(err)) throw err;
        still.push(item);
      }
    }
    pending = still;
    if (pending.length === 0) return;
    const elapsed = now() - start;
    if (elapsed >= timeoutMs) throw new OwnDistributionTimeoutError(pending.map((i) => i.appId));
    if (now() - lastProgress >= progressMs) {
      for (const item of pending) opts.onProgress(waitLine(item.appId, elapsed));
      lastProgress = now();
    }
    await sleep(pollMs);
  }
}

/**
 * Destroy `appId`'s address stack, with a progress line every 30 seconds.
 * CloudFront disables the distribution, deploys the change, and only then
 * deletes it, which takes minutes. A stack that does not exist is gone
 * already.
 */
export async function destroyOwnDistribution(
  target: Pick<OwnDistributionTarget, "stackPrefix" | "region" | "pulumiStateBucket">,
  appId: string,
  infraCreds: AwsCredentials,
  onProgress: Progress,
  opts: { progressMs?: number; now?: () => number } = {},
): Promise<void> {
  const now = opts.now ?? Date.now;
  const start = now();
  const timer = setInterval(
    () => onProgress(removeLine(appId, now() - start)),
    opts.progressMs ?? 30_000,
  );
  try {
    await whilePropagating(`pulumi destroy ${ownDistributionStackName(target.stackPrefix, appId)}`, () =>
      pulumiDestroyInline({
        stackName: ownDistributionStackName(target.stackPrefix, appId),
        projectName: ownDistributionProjectName(target.stackPrefix),
        pulumiStateBucket: target.pulumiStateBucket,
        region: target.region,
        stackPrefix: target.stackPrefix,
        awsCreds: infraCreds,
      }),
    );
  } finally {
    clearInterval(timer);
  }
}

/** Where `temp-own-distribution-<holder>` goes, and what it grants. */
export interface OwnDistributionPolicy {
  stackPrefix: string;
  accountId: string;
  region: string;
  storeArn: string;
  /** An app id, or `platform` for the platform's sync. */
  holder: string;
  /** Beside the install's or uninstall's own temp policy, which grants the state. */
  besideInstall?: boolean;
}

function policyDocument(p: OwnDistributionPolicy): string {
  return buildTempOwnDistributionPolicy(
    p.stackPrefix,
    p.holder === "platform" ? undefined : p.holder,
    p.accountId,
    p.region,
    p.storeArn,
    { besideInstall: p.besideInstall },
  );
}

/**
 * Attach `temp-own-distribution-<holder>` to install-infra under Manager.
 *
 * IAM caps a role's inline policies at 10,240 characters in total, and two
 * installs' temp policies plus one of these fill most of it. When the role
 * has no room, the attach waits for another install to detach its policies,
 * with a progress line each minute, for up to 15 minutes.
 */
export async function attachOwnDistributionPolicy(
  policy: OwnDistributionPolicy,
  managerCreds: AwsCredentials,
  onProgress: Progress,
  opts: {
    iam?: Pick<IAMClient, "send">;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<void> {
  const iam = opts.iam ?? new IAMClient({ credentials: managerCreds });
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const start = now();
  let lastProgress = -Infinity;
  for (;;) {
    try {
      await iam.send(
        new PutRolePolicyCommand({
          RoleName: `${policy.stackPrefix}-install-infra-role`,
          PolicyName: ownDistributionPolicyName(policy.holder),
          PolicyDocument: policyDocument(policy),
        }),
      );
      return;
    } catch (err) {
      if ((err as { name?: string }).name !== "LimitExceededException") throw err;
      if (now() - start >= 15 * 60_000) throw err;
      if (now() - lastProgress >= 60_000) {
        onProgress("Waiting for another install to finish before CloudFront work starts");
        lastProgress = now();
      }
      await sleep(15_000);
    }
  }
}

export async function detachOwnDistributionPolicy(
  policy: Pick<OwnDistributionPolicy, "stackPrefix" | "holder">,
  managerCreds: AwsCredentials,
  iam: Pick<IAMClient, "send"> = new IAMClient({ credentials: managerCreds }),
): Promise<void> {
  try {
    await iam.send(
      new DeleteRolePolicyCommand({
        RoleName: `${policy.stackPrefix}-install-infra-role`,
        PolicyName: ownDistributionPolicyName(policy.holder),
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
  }
}
