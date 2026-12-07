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
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";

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

async function billingBucketExists(
  creds: CostReportCredentials,
  target: CostReportTarget,
): Promise<boolean> {
  const s3 = new S3Client({ region: target.region, credentials: sdkCredentials(creds) });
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
): Promise<CostReportCheck> {
  const cur = new CostAndUsageReportServiceClient({
    region: "us-east-1",
    credentials: sdkCredentials(creds),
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
        on: await billingBucketExists(creds, target),
        allowed: null,
        bootstrapPredates: true,
      };
    }
    return { on: false, allowed: false, bootstrapPredates: false };
  }
}
