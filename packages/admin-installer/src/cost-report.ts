/**
 * Whether a deployment's cost report is on, and whether its AWS account
 * allows one, from the account's report definitions.
 *
 * The cost readers ask this to pick their source, and the report switch asks
 * it before it changes anything. The call runs with the admin's credentials,
 * whose role holds `cur:DescribeReportDefinitions` since the bootstrap that
 * added Cost Explorer. The report service answers in us-east-1 only.
 */
import {
  CostAndUsageReportServiceClient,
  DescribeReportDefinitionsCommand,
} from "@aws-sdk/client-cost-and-usage-report-service";
import { HeadBucketCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

export interface CostReportCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface CostReportTarget {
  stackPrefix: string;
  /** The deployment's region, where the billing bucket lives. */
  region: string;
  accountId: string;
}

export interface CostReportCheck {
  /** Whether the report definition `<prefix>-billing` exists. */
  on: boolean;
  /** Whether the account allows a cost report; null when the check could not tell. */
  allowed: boolean | null;
  /**
   * The admin-app role lacks the read, because the deployment's bootstrap
   * predates it. `on` then reflects whether the billing bucket exists.
   */
  bootstrapPredates: boolean;
}

/** The sentence for an account that refuses the cost report, at the check or at creation. */
export const COST_REPORT_DENIED_MESSAGE = "This AWS account does not allow cost reports.";

/**
 * The hint for a bootstrap that predates the cost reads: a switch change
 * refuses with it, and a Cost Explorer read fails with it. One sentence for
 * the CLI and admin-web, without backticks, which admin-web shows as typed.
 */
export const BOOTSTRAP_PREDATES_COST_READ =
  "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.";

/**
 * Why a switch change to `value` may not run, or null when it may: a
 * bootstrap that predates the report read refuses either change, and an
 * account that does not allow the report refuses turning it on. The install
 * operation and admin-web's switch ask it before anything changes.
 */
export function costReportRefusal(
  check: CostReportCheck,
  value: "on" | "off",
): { code: "REFUSED" | "COST_REPORT_DENIED"; message: string } | null {
  if (check.bootstrapPredates) return { code: "REFUSED", message: BOOTSTRAP_PREDATES_COST_READ };
  if (value === "on" && check.allowed === false) {
    return { code: "COST_REPORT_DENIED", message: COST_REPORT_DENIED_MESSAGE };
  }
  return null;
}

/** The report definitions are few; a cap keeps a looping token from running on. */
const MAX_PAGES = 20;

export function costReportName(stackPrefix: string): string {
  return `${stackPrefix}-billing`;
}

export function billingBucketName(target: CostReportTarget): string {
  return `${target.stackPrefix}-billing-${target.accountId}-${target.region}`;
}

function isAccessDenied(err: unknown): boolean {
  const name = (err as { name?: string }).name ?? "";
  const code = (err as { Code?: string }).Code ?? "";
  return /AccessDenied/.test(name) || /AccessDenied/.test(code);
}

function sdkCredentials(creds: CostReportCredentials) {
  return {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
  };
}

/**
 * Each Cost Explorer and cost report request gives up after 20 seconds, so a
 * request that hangs cannot hold the `cost-explorer` lock, inside whose
 * 30-second wait other callers fail, or a page of admin-web.
 */
export const COST_REQUEST_TIMEOUT_MS = 20_000;

/** The error of a cost request that timed out. */
export const COST_REQUEST_TIMEOUT_MESSAGE = "AWS did not answer in time.";

/** Overrides for tests: a local endpoint, and a shorter timeout. */
export interface CostClientOptions {
  endpoint?: string;
  requestTimeoutMs?: number;
}

/**
 * The request handler and endpoint every cost request's client takes, beside
 * its own region and credentials. The handler throws at the timeout; without
 * `throwOnRequestTimeout` it would only log a warning.
 */
export function costRequestConfig(options: CostClientOptions = {}) {
  return {
    requestHandler: {
      requestTimeout: options.requestTimeoutMs ?? COST_REQUEST_TIMEOUT_MS,
      throwOnRequestTimeout: true,
    },
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  };
}

/** Whether a cost request failed at its timeout. */
export function isCostRequestTimeout(err: unknown): boolean {
  const e = err as { name?: string; code?: string } | null;
  return e?.name === "TimeoutError" || e?.code === "ETIMEDOUT";
}

/** Whether the deployment's billing bucket exists; a refusal other than not-found throws. */
export async function billingBucketExists(
  creds: CostReportCredentials,
  target: CostReportTarget,
  options: CostClientOptions = {},
): Promise<boolean> {
  const s3 = new S3Client({
    region: target.region,
    credentials: sdkCredentials(creds),
    ...costRequestConfig(options),
  });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: billingBucketName(target) }));
    return true;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === "NotFound" || name === "NoSuchBucket") return false;
    throw err;
  }
}

/**
 * The deployment's report state. A deny that names a service control policy
 * or a resource control policy means the account allows no report; a deny
 * that names an identity-based policy means the bootstrap predates the read,
 * and the billing bucket's existence decides whether the report is on, as for
 * every deployment before the read. Any other deny counts as an account that
 * allows no report, so no update starts on an unclear answer.
 */
export async function checkCostReport(
  creds: CostReportCredentials,
  target: CostReportTarget,
  options: CostClientOptions = {},
): Promise<CostReportCheck> {
  try {
    return await describeCostReport(creds, target, options);
  } catch (err) {
    if (isCostRequestTimeout(err)) throw new Error(COST_REQUEST_TIMEOUT_MESSAGE);
    throw err;
  }
}

async function describeCostReport(
  creds: CostReportCredentials,
  target: CostReportTarget,
  options: CostClientOptions,
): Promise<CostReportCheck> {
  const cur = new CostAndUsageReportServiceClient({
    region: "us-east-1",
    credentials: sdkCredentials(creds),
    ...costRequestConfig(options),
  });
  const name = costReportName(target.stackPrefix);
  try {
    let NextToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await cur.send(new DescribeReportDefinitionsCommand({ NextToken }));
      if (answer.ReportDefinitions?.some((d) => d.ReportName === name)) {
        return { on: true, allowed: true, bootstrapPredates: false };
      }
      NextToken = answer.NextToken;
      if (!NextToken) break;
    }
    return { on: false, allowed: true, bootstrapPredates: false };
  } catch (err) {
    if (!isAccessDenied(err)) throw err;
    const message = err instanceof Error ? err.message : "";
    if (/identity-based policy/i.test(message)) {
      return {
        on: await billingBucketExists(creds, target, options),
        allowed: null,
        bootstrapPredates: true,
      };
    }
    return { on: false, allowed: false, bootstrapPredates: false };
  }
}

/** The part of a Pulumi state resource the switch reads. */
export interface CostReportStateResource {
  urn: string;
  type?: string;
}

/** Whether the stack's state holds the deployment's report and its billing bucket. */
export function costReportInState(
  resources: readonly CostReportStateResource[],
  stackPrefix: string,
): { report: boolean; bucket: boolean } {
  const name = costReportName(stackPrefix);
  const holds = (type: string) => resources.some((r) => r.urn.endsWith(`::${type}::${name}`));
  return {
    report: holds("aws:cur/reportDefinition:ReportDefinition"),
    bucket: holds("aws:s3/bucketV2:BucketV2"),
  };
}

/**
 * Whether the billing bucket holds at least one object. AWS writes a test
 * object when it creates a report, so every bucket that served a report holds
 * one, and a bucket whose report creation was refused stays empty. A failed
 * check answers yes, because a kept empty bucket costs nothing and a deleted
 * one cannot come back.
 */
export async function billingBucketHasObjects(
  creds: CostReportCredentials,
  target: CostReportTarget,
): Promise<boolean> {
  const s3 = new S3Client({
    region: target.region,
    credentials: sdkCredentials(creds),
    ...costRequestConfig(),
  });
  try {
    const answer = await s3.send(
      new ListObjectsV2Command({ Bucket: billingBucketName(target), MaxKeys: 1 }),
    );
    return (answer.KeyCount ?? answer.Contents?.length ?? 0) > 0;
  } catch (err) {
    console.warn(
      `Could not list ${billingBucketName(target)} (${(err as { name?: string }).name ?? String(err)}); keeping the bucket.`,
    );
    return true;
  }
}

export interface CostReportResolution {
  /** Whether the program declares the report definition. */
  costReport: boolean;
  /** With the report off, whether the program keeps the billing bucket and its policy. */
  keepBillingBucket: boolean;
}

/**
 * The switch an install runs with: the operator's request, or else what the
 * stack's state holds, so every update keeps the switch as it stands. With
 * the report off, a billing bucket in state stays while it holds report
 * files.
 */
export async function resolveCostReport(opts: {
  requested?: "on" | "off";
  resources: readonly CostReportStateResource[];
  stackPrefix: string;
  bucketHasObjects: () => Promise<boolean>;
}): Promise<CostReportResolution> {
  const inState = costReportInState(opts.resources, opts.stackPrefix);
  const costReport = opts.requested ? opts.requested === "on" : inState.report;
  const keepBillingBucket = !costReport && inState.bucket && (await opts.bucketHasObjects());
  return { costReport, keepBillingBucket };
}
