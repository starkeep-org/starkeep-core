import { S3Client, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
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

function makeS3Client(creds: STSCredentials, region: string): S3Client {
  return new S3Client({
    region,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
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
  const accountId = await getAccountId(creds);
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
