/**
 * How an install resolves the cost report switch (STA-148): the operator's
 * request, else the stack's state; whether a billing bucket stays when the
 * report goes off; and the orphan cleaner's billing candidates, which run
 * only while the switch is on.
 */
import { CloudWatchLogsClient, DeleteLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  CostAndUsageReportServiceClient,
  DeleteReportDefinitionCommand,
} from "@aws-sdk/client-cost-and-usage-report-service";
import { DeleteFunctionCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DeleteBucketCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeCloudDataServerOrphanCleaner,
  type CloudDataServerInstallConfig,
} from "../src/builtin-installs";
import { billingBucketHasObjects, costReportInState, resolveCostReport } from "../src/cost-report";

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t" };
const appCreds = { ...creds, expiration: new Date(0) };
const target = { stackPrefix: "sk", region: "us-east-2", accountId: "000000000000" };
const s3 = mockClient(S3Client);
const cur = mockClient(CostAndUsageReportServiceClient);
const logs = mockClient(CloudWatchLogsClient);
const lambda = mockClient(LambdaClient);

const STACK = "urn:pulumi:sk-cloud-data-server::sk-builtins";
const reportResource = {
  urn: `${STACK}::aws:cur/reportDefinition:ReportDefinition::sk-billing`,
  type: "aws:cur/reportDefinition:ReportDefinition",
};
const bucketResource = {
  urn: `${STACK}::aws:s3/bucketV2:BucketV2::sk-billing`,
  type: "aws:s3/bucketV2:BucketV2",
};
const filesBucketResource = {
  urn: `${STACK}::aws:s3/bucketV2:BucketV2::sk-files`,
  type: "aws:s3/bucketV2:BucketV2",
};
const otherReport = {
  urn: `${STACK}::aws:cur/reportDefinition:ReportDefinition::other-billing`,
  type: "aws:cur/reportDefinition:ReportDefinition",
};

beforeEach(() => {
  s3.reset();
  cur.reset();
  logs.reset();
  lambda.reset();
});

describe("costReportInState", () => {
  it("finds the deployment's own report and billing bucket by URN", () => {
    expect(costReportInState([reportResource, bucketResource, filesBucketResource], "sk")).toEqual({
      report: true,
      bucket: true,
    });
  });

  it("counts neither another deployment's report nor the files bucket", () => {
    expect(costReportInState([otherReport, filesBucketResource], "sk")).toEqual({
      report: false,
      bucket: false,
    });
  });
});

describe("resolveCostReport", () => {
  const never = vi.fn(async () => {
    throw new Error("must not ask");
  });

  it("keeps the report on when the state holds it and the operator asks nothing (CLOUD-SETUP-201)", async () => {
    expect(
      await resolveCostReport({
        resources: [reportResource, bucketResource],
        stackPrefix: "sk",
        bucketHasObjects: never,
      }),
    ).toEqual({ costReport: true, keepBillingBucket: false });
  });

  it("starts a new deployment with the report off and no bucket (CLOUD-SETUP-200)", async () => {
    expect(
      await resolveCostReport({ resources: [], stackPrefix: "sk", bucketHasObjects: never }),
    ).toEqual({ costReport: false, keepBillingBucket: false });
  });

  it("turns the report on when the operator asks, whatever the state holds (CLOUD-SETUP-202)", async () => {
    expect(
      await resolveCostReport({
        requested: "on",
        resources: [],
        stackPrefix: "sk",
        bucketHasObjects: never,
      }),
    ).toEqual({ costReport: true, keepBillingBucket: false });
  });

  it("turns the report off and keeps a bucket that holds report files (CLOUD-SETUP-204)", async () => {
    expect(
      await resolveCostReport({
        requested: "off",
        resources: [reportResource, bucketResource],
        stackPrefix: "sk",
        bucketHasObjects: async () => true,
      }),
    ).toEqual({ costReport: false, keepBillingBucket: true });
  });

  it("keeps a bucket that an earlier turn-off kept, on an update that asks nothing", async () => {
    expect(
      await resolveCostReport({
        resources: [bucketResource],
        stackPrefix: "sk",
        bucketHasObjects: async () => true,
      }),
    ).toEqual({ costReport: false, keepBillingBucket: true });
  });

  it("drops an empty bucket that a refused report creation left (CLOUD-SETUP-205)", async () => {
    expect(
      await resolveCostReport({
        resources: [bucketResource],
        stackPrefix: "sk",
        bucketHasObjects: async () => false,
      }),
    ).toEqual({ costReport: false, keepBillingBucket: false });
  });

  it("asks about the bucket's objects only when the report is off and the state holds a bucket", async () => {
    const ask = vi.fn(async () => true);
    await resolveCostReport({
      requested: "on",
      resources: [bucketResource],
      stackPrefix: "sk",
      bucketHasObjects: ask,
    });
    await resolveCostReport({
      requested: "off",
      resources: [],
      stackPrefix: "sk",
      bucketHasObjects: ask,
    });
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("billingBucketHasObjects", () => {
  it("lists at most one key of the deployment's billing bucket", async () => {
    s3.on(ListObjectsV2Command).resolves({ KeyCount: 1, Contents: [{ Key: "reports/x" }] });
    expect(await billingBucketHasObjects(creds, target)).toBe(true);
    expect(s3.commandCalls(ListObjectsV2Command)[0]!.args[0].input).toEqual({
      Bucket: "sk-billing-000000000000-us-east-2",
      MaxKeys: 1,
    });
  });

  it("says no for an empty bucket", async () => {
    s3.on(ListObjectsV2Command).resolves({ KeyCount: 0 });
    expect(await billingBucketHasObjects(creds, target)).toBe(false);
  });

  it("keeps the bucket when the check fails, because a deleted bucket cannot come back", async () => {
    s3.on(ListObjectsV2Command).rejects(
      Object.assign(new Error("Access Denied"), { name: "AccessDenied" }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await billingBucketHasObjects(creds, target)).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("the orphan cleaner's billing candidates", () => {
  const config = {
    stackPrefix: "sk",
    region: "us-east-2",
    accountId: "000000000000",
  } as CloudDataServerInstallConfig;

  function stubAll() {
    s3.on(DeleteBucketCommand).rejects(Object.assign(new Error("gone"), { name: "NoSuchBucket" }));
    logs.on(DeleteLogGroupCommand).resolves({});
    lambda.on(DeleteFunctionCommand).resolves({});
    cur.on(DeleteReportDefinitionCommand).resolves({});
    vi.spyOn(console, "log").mockImplementation(() => {});
  }

  it("clears an orphaned report and billing bucket while the switch is on", async () => {
    stubAll();
    await makeCloudDataServerOrphanCleaner(config, appCreds, () => true)(new Set());
    expect(cur.commandCalls(DeleteReportDefinitionCommand)).toHaveLength(1);
    const buckets = s3.commandCalls(DeleteBucketCommand).map((c) => c.args[0].input.Bucket);
    expect(buckets).toContain("sk-billing-000000000000-us-east-2");
  });

  it("leaves the report and the billing bucket alone while the switch is off", async () => {
    stubAll();
    await makeCloudDataServerOrphanCleaner(config, appCreds, () => false)(new Set());
    expect(cur.commandCalls(DeleteReportDefinitionCommand)).toHaveLength(0);
    const buckets = s3.commandCalls(DeleteBucketCommand).map((c) => c.args[0].input.Bucket);
    expect(buckets).toEqual(["sk-files-000000000000-us-east-2"]);
  });
});
