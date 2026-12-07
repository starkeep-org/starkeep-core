/**
 * The account check behind the cost report switch and the cost readers:
 * whether the deployment's report is on, whether the account allows one, and
 * the billing-bucket fallback for a bootstrap that predates the read.
 */
import {
  CostAndUsageReportServiceClient,
  DescribeReportDefinitionsCommand,
} from "@aws-sdk/client-cost-and-usage-report-service";
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { checkCostReport } from "../src/cost-report";

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t" };
const target = { stackPrefix: "sk", region: "us-east-2", accountId: "000000000000" };
const cur = mockClient(CostAndUsageReportServiceClient);
const s3 = mockClient(S3Client);

const PRINCIPAL = "User: arn:aws:sts::000000000000:assumed-role/sk-app-admin-role/x";
function denied(tail: string) {
  return Object.assign(
    new Error(`${PRINCIPAL} is not authorized to perform: cur:DescribeReportDefinitions ${tail}`),
    { name: "AccessDeniedException" },
  );
}
const definition = (ReportName: string) => ({
  ReportName,
  TimeUnit: "DAILY" as const,
  Format: "textORcsv" as const,
  Compression: "GZIP" as const,
  AdditionalSchemaElements: [],
  S3Bucket: `${ReportName}-bucket`,
  S3Prefix: "reports",
  S3Region: "us-east-2" as const,
});

beforeEach(() => {
  cur.reset();
  s3.reset();
});

describe("checkCostReport", () => {
  it("reads the report as on when the definition <prefix>-billing exists, asking us-east-1", async () => {
    cur.on(DescribeReportDefinitionsCommand).resolves({
      ReportDefinitions: [definition("other-billing"), definition("sk-billing")],
    });
    expect(await checkCostReport(creds, target)).toEqual({
      on: true,
      allowed: true,
      bootstrapPredates: false,
    });
    expect(await cur.call(0).thisValue.config.region()).toBe("us-east-1");
  });

  it("follows every page, because the API takes no name filter", async () => {
    cur
      .on(DescribeReportDefinitionsCommand)
      .resolvesOnce({ ReportDefinitions: [definition("a-billing")], NextToken: "n" })
      .resolvesOnce({ ReportDefinitions: [definition("sk-billing")] });
    expect((await checkCostReport(creds, target)).on).toBe(true);
    expect(cur.commandCalls(DescribeReportDefinitionsCommand)[1]!.args[0].input.NextToken).toBe(
      "n",
    );
  });

  it("does not count another deployment's definition", async () => {
    cur.on(DescribeReportDefinitionsCommand).resolves({
      ReportDefinitions: [definition("sk2-billing"), definition("xsk-billing")],
    });
    expect(await checkCostReport(creds, target)).toEqual({
      on: false,
      allowed: true,
      bootstrapPredates: false,
    });
  });

  it.each([
    [
      "an explicit deny in a service control policy",
      "with an explicit deny in a service control policy",
    ],
    [
      "an implicit deny by a service control policy",
      "because no service control policy allows the cur:DescribeReportDefinitions action",
    ],
    [
      "an explicit deny in a resource control policy",
      "with an explicit deny in a resource control policy",
    ],
  ])("reads the account as refusing the report on %s", async (_label, tail) => {
    cur.on(DescribeReportDefinitionsCommand).rejects(denied(tail));
    expect(await checkCostReport(creds, target)).toEqual({
      on: false,
      allowed: false,
      bootstrapPredates: false,
    });
  });

  it("reads an unclear deny as refusing the report, so no update starts on it", async () => {
    cur
      .on(DescribeReportDefinitionsCommand)
      .rejects(Object.assign(new Error("Access denied"), { name: "AccessDeniedException" }));
    expect(await checkCostReport(creds, target)).toEqual({
      on: false,
      allowed: false,
      bootstrapPredates: false,
    });
  });

  describe("a bootstrap that predates the read", () => {
    const identityDeny = denied(
      "because no identity-based policy allows the cur:DescribeReportDefinitions action",
    );

    it("reads the report as on when the billing bucket exists", async () => {
      cur.on(DescribeReportDefinitionsCommand).rejects(identityDeny);
      s3.on(HeadBucketCommand).resolves({});
      expect(await checkCostReport(creds, target)).toEqual({
        on: true,
        allowed: null,
        bootstrapPredates: true,
      });
      expect(s3.commandCalls(HeadBucketCommand)[0]!.args[0].input.Bucket).toBe(
        "sk-billing-000000000000-us-east-2",
      );
    });

    it("reads the report as off when there is no billing bucket", async () => {
      cur.on(DescribeReportDefinitionsCommand).rejects(identityDeny);
      s3.on(HeadBucketCommand).rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
      expect(await checkCostReport(creds, target)).toEqual({
        on: false,
        allowed: null,
        bootstrapPredates: true,
      });
    });
  });

  it("passes any other error on", async () => {
    cur
      .on(DescribeReportDefinitionsCommand)
      .rejects(Object.assign(new Error("Internal failure"), { name: "InternalErrorException" }));
    await expect(checkCostReport(creds, target)).rejects.toThrow("Internal failure");
  });
});
