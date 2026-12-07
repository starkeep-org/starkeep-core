/**
 * The cost table's rows: the report reader's sums, the shared labels and
 * order for both sources, and the month-end projection.
 */
import { gzipSync } from "node:zlib";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { makeDataDir } from "./helpers";

// The module reaches the cost cache's lock, which resolves STARKEEP_DIR on load.
process.env.STARKEEP_DIR = makeDataDir("costs-");
const { fetchMtdCostsByService, labelServiceCosts, projectFullMonth } =
  await import("../src/costs");

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t", expiration: "" };
const s3 = mockClient(S3Client);
const sts = mockClient(STSClient);

function body(text: string | Uint8Array) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return {
    transformToString: async () => new TextDecoder().decode(bytes),
    transformToByteArray: async () => bytes,
  };
}

/** A delivered report for this month whose one CSV holds `rows`. */
function deliver(rows: Array<[code: string, cost: string, type?: string]>) {
  const csv = [
    "identity/LineItemId,lineItem/LineItemType,lineItem/ProductCode,lineItem/UnblendedCost",
    ...rows.map(([code, cost, type], i) => `${i},${type ?? "Usage"},${code},${cost}`),
  ].join("\n");
  s3.on(ListObjectsV2Command).resolves({
    Contents: [{ Key: "reports/sk-billing/x/sk-billing-Manifest.json" }],
  });
  s3.on(GetObjectCommand, { Key: "reports/sk-billing/x/sk-billing-Manifest.json" }).resolves({
    Body: body(JSON.stringify({ reportKeys: ["reports/sk-billing/x/part-1.csv.gz"] })),
  } as never);
  s3.on(GetObjectCommand, { Key: "reports/sk-billing/x/part-1.csv.gz" }).resolves({
    Body: body(gzipSync(csv)),
  } as never);
}

beforeEach(() => {
  s3.reset();
  sts.reset();
  sts.on(GetCallerIdentityCommand).resolves({ Account: "000000000000" });
});

describe("the cost report's rows", () => {
  it("sums each service and lists them from the largest cost down, with the totals' parts", async () => {
    deliver([
      ["AmazonS3", "0.10"],
      ["AWSLambda", "0.70"],
      ["AmazonS3", "0.20"],
      ["AWSLambda", "0.50"],
    ]);
    const rows = await fetchMtdCostsByService(creds, "sk", "us-east-2");
    expect(rows?.slice(0, 2)).toEqual([
      { service: "Lambda", amount: expect.closeTo(1.2, 10) },
      { service: "S3", amount: expect.closeTo(0.3, 10) },
    ]);
  });

  // STA-165: the report names the database's product `AuroraDSQL`.
  it.each(["AuroraDSQL", "AmazonAuroraDSQL"])(
    "shows the report's %s as Aurora DSQL",
    async (code) => {
      deliver([[code, "2.02"]]);
      const rows = await fetchMtdCostsByService(creds, "sk", "us-east-2");
      expect(rows?.[0]).toEqual({ service: "Aurora DSQL", amount: 2.02 });
      expect(rows?.some((r) => r.service === code)).toBe(false);
    },
  );

  it("leaves out tax, credits, refunds, reserved-instance and Savings Plan recurring fees", async () => {
    deliver([
      ["AWSLambda", "1.20"],
      ["AWSLambda", "0.10", "Tax"],
      ["AWSLambda", "-0.50", "Credit"],
      ["AWSLambda", "-0.20", "Refund"],
      ["AmazonEC2", "3.00", "RIFee"],
      ["ComputeSavingsPlans", "4.00", "SavingsPlanRecurringFee"],
      ["AmazonRoute53", "0.50", "Fee"],
    ]);
    const rows = await fetchMtdCostsByService(creds, "sk", "us-east-2");
    expect(rows?.find((r) => r.service === "Lambda")?.amount).toBeCloseTo(1.2, 10);
    expect(rows?.find((r) => r.service === "AmazonRoute53")?.amount).toBe(0.5);
    expect(rows?.reduce((sum, r) => sum + r.amount, 0)).toBeCloseTo(1.7, 10);
  });

  it("answers null while no report for the month has arrived", async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [] });
    expect(await fetchMtdCostsByService(creds, "sk", "us-east-2")).toBeNull();
  });

  it("shows another service under its product code", async () => {
    deliver([
      ["AWSLambda", "1.00"],
      ["AmazonDynamoDB", "0.40"],
    ]);
    const rows = await fetchMtdCostsByService(creds, "sk", "us-east-2");
    expect(rows).toContainEqual({ service: "AmazonDynamoDB", amount: 0.4 });
  });
});

describe("labelServiceCosts", () => {
  it("labels Cost Explorer's names for Lambda, S3 and Aurora DSQL, and keeps every other name", () => {
    expect(
      labelServiceCosts({
        "AWS Lambda": 1.2,
        "Amazon Simple Storage Service": 0.3,
        "Aurora DSQL": 2.02,
        "Amazon DynamoDB": 0.4,
      }),
    ).toEqual([
      { service: "Aurora DSQL", amount: 2.02 },
      { service: "Lambda", amount: 1.2 },
      { service: "Amazon DynamoDB", amount: 0.4 },
      { service: "S3", amount: 0.3 },
    ]);
  });

  // Q9's recommended answer (CLOUD-RUN-007).
  it("lists Lambda, S3 and Aurora DSQL at $0.00 when they cost nothing", () => {
    expect(labelServiceCosts({ AWSLambda: 0.5 })).toEqual([
      { service: "Lambda", amount: 0.5 },
      { service: "S3", amount: 0 },
      { service: "Aurora DSQL", amount: 0 },
    ]);
    expect(labelServiceCosts({ "AWS Lambda": 0 }).map((r) => r.service)).toEqual([
      "Lambda",
      "S3",
      "Aurora DSQL",
    ]);
  });

  // Q10's recommended answer (CLOUD-RUN-009).
  it("leaves out another service whose cost rounds to $0.00", () => {
    const rows = labelServiceCosts({
      AWSLambda: 1,
      AmazonDynamoDB: 0.00000075,
      "Amazon DynamoDB": 0.004,
      AmazonSNS: 0.005,
    });
    expect(rows.map((r) => r.service)).toEqual(["Lambda", "AmazonSNS", "S3", "Aurora DSQL"]);
  });
});

describe("projectFullMonth", () => {
  it("scales each cost from the days elapsed to the whole month", () => {
    const tenthOfNovember = new Date(2026, 10, 10, 12);
    expect(projectFullMonth([{ service: "Lambda", amount: 1.2 }], tenthOfNovember)).toEqual([
      { service: "Lambda", amount: expect.closeTo(3.6, 10) },
    ]);
  });
});
