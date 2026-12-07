import { S3Client, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  checkCostReport,
  COST_REQUEST_TIMEOUT_MESSAGE,
  costRequestConfig,
  isCostRequestTimeout,
  type CostReportCheck,
} from "@starkeep/admin-installer/cost-report";
import { cachedCostExplorerCosts, freshCachedCosts, type CachedCosts } from "./cost-cache";
import {
  CostExplorerError,
  fetchCostExplorerCosts,
  inCostExplorerRange,
  type CostExplorerErrorKind,
} from "./cost-explorer";
import type { STSCredentials } from "./credentials";

export interface ServiceCost {
  service: string;
  amount: number;
}

/**
 * Starkeep's own services under a short label, by the name each source gives
 * them: the report's product codes and Cost Explorer's display names. Every
 * other service keeps its source's own name.
 */
const SERVICE_LABELS: Record<string, string> = {
  AWSLambda: "Lambda",
  "AWS Lambda": "Lambda",
  AmazonS3: "S3",
  "Amazon Simple Storage Service": "S3",
  AuroraDSQL: "Aurora DSQL",
  AmazonAuroraDSQL: "Aurora DSQL",
  "Aurora DSQL": "Aurora DSQL",
};

/** Starkeep's own services, which the table always lists, at $0.00 too. */
const STARKEEP_SERVICES = ["Lambda", "S3", "Aurora DSQL"];

/**
 * The table's rows from a source's cost by service name, for both sources:
 * Starkeep's services under their short labels and always listed, every
 * other service under its source's name and only when its cost shows as more
 * than $0.00, from the largest cost down.
 */
export function labelServiceCosts(raw: Record<string, number>): ServiceCost[] {
  const byLabel = new Map<string, number>(STARKEEP_SERVICES.map((s) => [s, 0]));
  for (const [name, amount] of Object.entries(raw)) {
    const label = SERVICE_LABELS[name] ?? name;
    byLabel.set(label, (byLabel.get(label) ?? 0) + amount);
  }
  const rank = (service: string) => {
    const i = STARKEEP_SERVICES.indexOf(service);
    return i === -1 ? STARKEEP_SERVICES.length : i;
  };
  return [...byLabel]
    .map(([service, amount]) => ({ service, amount }))
    .filter(
      ({ service, amount }) =>
        rank(service) < STARKEEP_SERVICES.length || Math.abs(amount) >= 0.005,
    )
    .sort((a, b) => b.amount - a.amount || rank(a.service) - rank(b.service));
}

const SKIP_LINE_ITEM_TYPES = new Set([
  "Tax",
  "Credit",
  "Refund",
  "RIFee",
  "SavingsPlanRecurringFee",
]);

// Every request of a cost read gives up after 20 seconds (`costRequestConfig`).
function makeS3Client(creds: STSCredentials, region: string): S3Client {
  return new S3Client({
    region,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
    ...costRequestConfig(),
  });
}

async function getAccountId(creds: STSCredentials): Promise<string> {
  const sts = new STSClient({
    region: "us-east-1",
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
    ...costRequestConfig(),
  });
  const { Account } = await sts.send(new GetCallerIdentityCommand({}));
  if (!Account) throw new Error("Could not determine AWS account ID");
  return Account;
}

function billingPeriodPrefix(reportName: string, today = new Date()): string {
  const y = today.getFullYear();
  const m = today.getMonth(); // 0-based
  const pad = (n: number) => String(n).padStart(2, "0");
  const start = `${y}${pad(m + 1)}01`;
  // End date is first day of next month.
  const endDate = new Date(y, m + 1, 1);
  const end = `${endDate.getFullYear()}${pad(endDate.getMonth() + 1)}01`;
  return `reports/${reportName}/${start}-${end}/`;
}

async function decompressGzip(compressed: Uint8Array): Promise<string> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  // Ensure the buffer is a plain ArrayBuffer before passing to the Web Streams API.
  writer.write(new Uint8Array(compressed) as unknown as Uint8Array<ArrayBuffer>);
  writer.close();

  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

// RFC 4180 CSV field parser — handles quoted fields containing commas and escaped quotes.
function parseRow(line: string): string[] {
  const fields: string[] = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      i++;
      let value = "";
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') {
          value += '"';
          i += 2;
        } else if (line[i] === '"') {
          i++;
          break;
        } else {
          value += line[i++];
        }
      }
      fields.push(value);
      if (line[i] === ",") i++;
    } else {
      const end = line.indexOf(",", i);
      if (end === -1) {
        fields.push(line.slice(i).trim());
        break;
      }
      fields.push(line.slice(i, end).trim());
      i = end + 1;
    }
  }
  return fields;
}

function parseCsvCosts(csv: string): Record<string, number> {
  const lines = csv.split("\n");
  if (lines.length < 2) return {};

  const headers = parseRow(lines[0]!);
  const productCodeIdx = headers.indexOf("lineItem/ProductCode");
  const costIdx = headers.indexOf("lineItem/UnblendedCost");
  const typeIdx = headers.indexOf("lineItem/LineItemType");

  if (productCodeIdx === -1 || costIdx === -1) return {};

  const totals: Record<string, number> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.trim()) continue;
    const cols = parseRow(line);
    if (typeIdx !== -1 && SKIP_LINE_ITEM_TYPES.has(cols[typeIdx] ?? "")) continue;
    const service = cols[productCodeIdx] ?? "";
    const amount = parseFloat(cols[costIdx] ?? "0");
    if (service && !isNaN(amount)) {
      totals[service] = (totals[service] ?? 0) + amount;
    }
  }
  return totals;
}

/**
 * The month-end projection beside the month-to-date costs: each service's
 * cost scaled from the days so far to the whole month.
 */
export function projectFullMonth(costs: ServiceCost[], today = new Date()): ServiceCost[] {
  const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  // Days elapsed = day-of-month (1-based), minimum 1 to avoid division by zero.
  const daysElapsed = Math.max(today.getDate(), 1);
  const factor = daysInMonth / daysElapsed;
  return costs.map(({ service, amount }) => ({
    service,
    amount: amount * factor,
  }));
}

// The CUR *service* (ReportDefinition API) is us-east-1-only, but the
// delivery bucket lives in the stack's deployment region.
/**
 * The cost by service for the month that holds `month` (default: this
 * month), from the deployment's cost and usage report. Null when no report
 * for the month has arrived.
 */
export async function fetchMtdCostsByService(
  creds: STSCredentials,
  stackPrefix: string,
  region: string,
  month: Date = new Date(),
): Promise<ServiceCost[] | null> {
  return readReportCosts(creds, await getAccountId(creds), stackPrefix, region, month);
}

async function readReportCosts(
  creds: STSCredentials,
  accountId: string,
  stackPrefix: string,
  region: string,
  month: Date,
): Promise<ServiceCost[] | null> {
  const billingBucket = `${stackPrefix}-billing-${accountId}-${region}`;
  const reportName = `${stackPrefix}-billing`;

  const s3 = makeS3Client(creds, region);
  const prefix = billingPeriodPrefix(reportName, month);

  const listed = await s3.send(new ListObjectsV2Command({ Bucket: billingBucket, Prefix: prefix }));
  if (!listed.Contents?.length) return null;

  // Find manifest file.
  const manifestKey = listed.Contents.find((o) => o.Key?.endsWith("-Manifest.json"))?.Key;
  if (!manifestKey) return null;

  const manifestObj = await s3.send(
    new GetObjectCommand({ Bucket: billingBucket, Key: manifestKey }),
  );
  const manifestText = await manifestObj.Body!.transformToString();
  const manifest = JSON.parse(manifestText) as { reportKeys?: string[] };
  const reportKeys = manifest.reportKeys ?? [];

  const rawByService: Record<string, number> = {};
  for (const key of reportKeys) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: billingBucket, Key: key }));
    const bytes = await obj.Body!.transformToByteArray();
    const csv = await decompressGzip(bytes);
    const chunk = parseCsvCosts(csv);
    for (const [service, amount] of Object.entries(chunk)) {
      rawByService[service] = (rawByService[service] ?? 0) + amount;
    }
  }

  return labelServiceCosts(rawByService);
}

/** Where a cost table came from. */
export type CostSource = "report" | "cost-explorer";

/** What the Costs section and `starkeep cloud cost` show for a month. */
export type CostsAnswer =
  | {
      kind: "rows";
      source: CostSource;
      costs: ServiceCost[];
      /** The month-end projection; null for a past month. */
      projection: ServiceCost[] | null;
      /** ISO time of the Cost Explorer request the rows come from. */
      asOf?: string;
    }
  /** The report is on, and no report covers the month yet. */
  | { kind: "not-arrived"; source: "report" }
  /** The report is off, and no answer under six hours old exists. */
  | { kind: "needs-ask"; source: "cost-explorer" }
  /** Cost Explorer names no service for the month, or does not hold it. */
  | { kind: "no-data"; source: "cost-explorer"; asOf?: string }
  | { kind: "error"; source: "cost-explorer"; error: CostExplorerErrorKind; message: string };

export interface ReadCostsOptions {
  creds: STSCredentials;
  stackPrefix: string;
  region: string;
  /** Any day of the month to read; default this month. */
  month?: Date;
  /** Whether a Cost Explorer request, at $0.01, may run. */
  ask: boolean;
  now?: Date;
}

const sameMonth = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();

function explorerAnswer(month: Date, cached: CachedCosts): CostsAnswer {
  if (!cached.raw) return { kind: "no-data", source: "cost-explorer", asOf: cached.askedAt };
  const costs = labelServiceCosts(cached.raw);
  // The table and its projection describe the moment of the request.
  const askedAt = new Date(cached.askedAt);
  return {
    kind: "rows",
    source: "cost-explorer",
    costs,
    projection: sameMonth(month, askedAt) ? projectFullMonth(costs, askedAt) : null,
    asOf: cached.askedAt,
  };
}

/**
 * The deployment's cost report switch, from the account's report
 * definitions: whether the report is on, whether the account allows one, and
 * whether the bootstrap predates the read. `starkeep cloud cost report` and
 * admin-web's switch ask it before they change anything.
 */
export async function readCostReportSwitch(options: {
  creds: STSCredentials;
  stackPrefix: string;
  region: string;
}): Promise<CostReportCheck> {
  return plainTimeouts(async () => {
    const accountId = await getAccountId(options.creds);
    return checkCostReport(options.creds, {
      stackPrefix: options.stackPrefix,
      region: options.region,
      accountId,
    });
  });
}

/** A request that timed out ends with a plain error, not the SDK's. */
async function plainTimeouts<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (isCostRequestTimeout(err)) throw new Error(COST_REQUEST_TIMEOUT_MESSAGE);
    throw err;
  }
}

/**
 * The month's costs from the deployment's source: the cost report while it is
 * on, and Cost Explorer while it is off. Cost Explorer answers come from the
 * shared six-hour cache; a request runs only when `ask` is true.
 */
export async function readCosts(options: ReadCostsOptions): Promise<CostsAnswer> {
  return plainTimeouts(() => readCostsFromSource(options));
}

async function readCostsFromSource(options: ReadCostsOptions): Promise<CostsAnswer> {
  const { creds, stackPrefix, region, ask } = options;
  const now = options.now ?? new Date();
  const month = options.month ?? now;
  const accountId = await getAccountId(creds);
  const report = await checkCostReport(creds, { stackPrefix, region, accountId });

  if (report.on) {
    let costs: ServiceCost[] | null;
    try {
      costs = await readReportCosts(creds, accountId, stackPrefix, region, month);
    } catch (err) {
      const code = (err as { Code?: string }).Code ?? (err as { name?: string }).name;
      if (code !== "NoSuchBucket") throw err;
      costs = null;
    }
    if (!costs) return { kind: "not-arrived", source: "report" };
    return {
      kind: "rows",
      source: "report",
      costs,
      projection: sameMonth(month, now) ? projectFullMonth(costs, now) : null,
    };
  }

  if (!inCostExplorerRange(month, now)) return { kind: "no-data", source: "cost-explorer" };
  const fresh = freshCachedCosts(accountId, month, now);
  if (fresh) return explorerAnswer(month, fresh);
  if (!ask) return { kind: "needs-ask", source: "cost-explorer" };
  try {
    // The cache reads the clock itself unless a test fixes it, because a
    // caller that waits for another's request may outlast `now`.
    const cached = await cachedCostExplorerCosts({
      accountId,
      month,
      ...(options.now ? { now: options.now } : {}),
      ask: () => fetchCostExplorerCosts(creds, month, { now }),
    });
    return explorerAnswer(month, cached);
  } catch (err) {
    if (!(err instanceof CostExplorerError)) throw err;
    return { kind: "error", source: "cost-explorer", error: err.kind, message: err.message };
  }
}
