/**
 * readCosts: the one place that picks the cost source. With the deployment's
 * cost report on it reads the report and never asks Cost Explorer; with the
 * report off it answers from the shared cache, or asks Cost Explorer only when
 * the caller says so.
 */
import { gzipSync } from "node:zlib";
import { CostExplorerClient, GetCostAndUsageCommand } from "@aws-sdk/client-cost-explorer";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDataDir } from "./helpers";

const dir = makeDataDir("read-costs-");
process.env.STARKEEP_DIR = dir;

const report = vi.hoisted(() => ({
  check: { on: false, allowed: true as boolean | null, bootstrapPredates: false },
}));
vi.mock("@starkeep/admin-installer/cost-report", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/cost-report")>()),
  checkCostReport: async () => report.check,
}));

const { readCosts } = await import("../src/costs");

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t", expiration: "" };
const ce = mockClient(CostExplorerClient);
const s3 = mockClient(S3Client);
const sts = mockClient(STSClient);
const tenthOfNovember = new Date(2026, 10, 10, 14, 5);
const base = { creds, stackPrefix: "sk", region: "us-east-2" };

function ceAnswers(groups: Array<[string, string]>) {
  ce.on(GetCostAndUsageCommand).resolves({
    ResultsByTime: [
      {
        Groups: groups.map(([name, amount]) => ({
          Keys: [name],
          Metrics: { UnblendedCost: { Amount: amount, Unit: "USD" } },
        })),
      },
    ],
  });
}

function deliverReport(rows: Array<[string, string]>) {
  const csv = [
    "lineItem/LineItemType,lineItem/ProductCode,lineItem/UnblendedCost",
    ...rows.map(([code, cost]) => `Usage,${code},${cost}`),
  ].join("\n");
  s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "r/x-Manifest.json" }] });
  s3.on(GetObjectCommand, { Key: "r/x-Manifest.json" }).resolves({
    Body: { transformToString: async () => JSON.stringify({ reportKeys: ["r/1.csv.gz"] }) },
  } as never);
  s3.on(GetObjectCommand, { Key: "r/1.csv.gz" }).resolves({
    Body: { transformToByteArray: async () => gzipSync(csv) },
  } as never);
}

beforeEach(() => {
  ce.reset();
  s3.reset();
  sts.reset();
  sts.on(GetCallerIdentityCommand).resolves({ Account: "000000000000" });
  rmSync(join(dir, "cost-explorer-cache.json"), { force: true });
  report.check = { on: false, allowed: true, bootstrapPredates: false };
});

describe("readCosts with the report on", () => {
  it("reads the report, with the projection, and never asks Cost Explorer", async () => {
    report.check = { on: true, allowed: true, bootstrapPredates: false };
    deliverReport([
      ["AWSLambda", "1.20"],
      ["AmazonS3", "0.30"],
    ]);
    const answer = await readCosts({ ...base, ask: true, now: tenthOfNovember });
    expect(answer).toMatchObject({
      kind: "rows",
      source: "report",
      costs: [
        { service: "Lambda", amount: 1.2 },
        { service: "S3", amount: 0.3 },
        { service: "Aurora DSQL", amount: 0 },
      ],
    });
    expect(answer.kind === "rows" && answer.projection?.[0]?.amount).toBeCloseTo(3.6, 10);
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(0);
  });

  it("says the report has not arrived when none covers the month", async () => {
    report.check = { on: true, allowed: true, bootstrapPredates: false };
    s3.on(ListObjectsV2Command).resolves({ Contents: [] });
    expect(await readCosts({ ...base, ask: true })).toEqual({
      kind: "not-arrived",
      source: "report",
    });
    s3.on(ListObjectsV2Command).rejects(Object.assign(new Error("x"), { name: "NoSuchBucket" }));
    expect((await readCosts({ ...base, ask: true })).kind).toBe("not-arrived");
  });

  it("reads the report on a bootstrap that predates the read while the billing bucket exists", async () => {
    report.check = { on: true, allowed: null, bootstrapPredates: true };
    deliverReport([["AWSLambda", "1.00"]]);
    expect((await readCosts({ ...base, ask: false })).kind).toBe("rows");
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(0);
  });
});

describe("readCosts with the report off", () => {
  it("makes no request without ask, and answers needs-ask", async () => {
    ceAnswers([["AWS Lambda", "1.2"]]);
    expect(await readCosts({ ...base, ask: false })).toEqual({
      kind: "needs-ask",
      source: "cost-explorer",
    });
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(0);
  });

  it("asks on request, then serves the same answer from the cache, projected from the day of the request", async () => {
    ceAnswers([
      ["AWS Lambda", "1.2"],
      ["Amazon DynamoDB", "0.4"],
    ]);
    const first = await readCosts({ ...base, ask: true, now: tenthOfNovember });
    expect(first).toMatchObject({
      kind: "rows",
      source: "cost-explorer",
      asOf: tenthOfNovember.toISOString(),
      costs: [
        { service: "Lambda", amount: 1.2 },
        { service: "Amazon DynamoDB", amount: 0.4 },
        { service: "S3", amount: 0 },
        { service: "Aurora DSQL", amount: 0 },
      ],
    });
    expect(first.kind === "rows" && first.projection?.[0]?.amount).toBeCloseTo(3.6, 10);

    const twoHoursLater = new Date(tenthOfNovember.getTime() + 2 * 3_600_000);
    const second = await readCosts({ ...base, ask: false, now: twoHoursLater });
    expect(second).toEqual(first);
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(1);
  });

  it("answers no data for a month Cost Explorer names no service in", async () => {
    ceAnswers([]);
    expect(await readCosts({ ...base, ask: true, now: tenthOfNovember })).toEqual({
      kind: "no-data",
      source: "cost-explorer",
      asOf: tenthOfNovember.toISOString(),
    });
  });

  it("answers no data for a month further back than 13 months, without a request", async () => {
    const answer = await readCosts({
      ...base,
      ask: true,
      month: new Date(2025, 8, 1),
      now: tenthOfNovember,
    });
    expect(answer).toEqual({ kind: "no-data", source: "cost-explorer" });
    expect(ce.commandCalls(GetCostAndUsageCommand)).toHaveLength(0);
  });

  it("shows a past month without a projection", async () => {
    ceAnswers([["AWS Lambda", "1.2"]]);
    const answer = await readCosts({
      ...base,
      ask: true,
      month: new Date(2026, 9, 1),
      now: tenthOfNovember,
    });
    expect(answer).toMatchObject({ kind: "rows", projection: null });
    expect(ce.commandCalls(GetCostAndUsageCommand)[0]!.args[0].input.TimePeriod).toEqual({
      Start: "2026-10-01",
      End: "2026-11-01",
    });
  });

  it("turns Cost Explorer's errors into error kinds with their messages", async () => {
    ce.on(GetCostAndUsageCommand).rejects(
      Object.assign(new Error("User not enabled for cost explorer access"), {
        name: "AccessDeniedException",
      }),
    );
    expect(await readCosts({ ...base, ask: true })).toEqual({
      kind: "error",
      source: "cost-explorer",
      error: "not-enabled",
      message: "Open Cost Explorer once in the AWS console.",
    });
  });
});
