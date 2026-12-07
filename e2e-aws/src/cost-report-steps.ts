/**
 * The cost report switch on a real stack (STA-148).
 *
 * The baseline step runs before the cloud data server install and records
 * whether the install is cold and whether the stack holds a report. After the
 * install, a cold stack holds no report and no billing bucket
 * (CLOUD-SETUP-200), and a warm one keeps the switch as it stood
 * (CLOUD-SETUP-201). The extended run (STARKEEP_AWS_TEARDOWN=all) then turns
 * the report on, off and on again, and checks the billing bucket's files at
 * each turn (CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206).
 *
 * The reads run as the admin-app role, which the bootstrap grants the report
 * read and the billing bucket's listing; the Lambda lookup uses the ambient
 * credentials, as the install step's bundle check does.
 */
import { expect, it } from "vitest";
import { GetFunctionConfigurationCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import {
  billingBucketExists,
  billingBucketName,
  checkCostReport,
} from "@starkeep/admin-installer/cost-report";
import { REGION, STACK_PREFIX, TEARDOWN } from "./env.js";
import { runInstallCli, type AdminSession } from "./installers.js";
import type { RunPaths } from "./run-state.js";

interface CostReportState {
  report: boolean;
  bucket: boolean;
  keys: string[];
}

/** AWS writes its test object shortly after it creates a report. */
const TEST_OBJECT_WAIT_MS = 5 * 60 * 1000;
/** Three cloud data server updates, each up to 20 minutes. */
const CYCLE_TIMEOUT_MS = 75 * 60 * 1000;

export function costReportSteps(options: {
  paths: RunPaths;
  session: () => AdminSession;
  /** The AWS account id, from the bootstrap stack's outputs. */
  accountId: () => string;
}) {
  let baseline: { cold: boolean; report: boolean } | null = null;

  const target = () => ({
    stackPrefix: STACK_PREFIX,
    region: REGION,
    accountId: options.accountId(),
  });
  const creds = () => options.session().awsCredentials;

  async function keysOf(): Promise<string[]> {
    const s3 = new S3Client({ region: REGION, credentials: creds() });
    const keys: string[] = [];
    let ContinuationToken: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: billingBucketName(target()), ContinuationToken }),
      );
      keys.push(...(page.Contents ?? []).map((o) => o.Key!));
      ContinuationToken = page.NextContinuationToken;
    } while (ContinuationToken);
    return keys.sort();
  }

  async function state(): Promise<CostReportState> {
    const check = await checkCostReport(creds(), target());
    expect(check.bootstrapPredates, "the bootstrap grants the report read").toBe(false);
    const bucket = await billingBucketExists(creds(), target());
    return { report: check.on, bucket, keys: bucket ? await keysOf() : [] };
  }

  /** Wait for at least one object in the billing bucket, such as AWS's test object. */
  async function keysOnceWritten(): Promise<string[]> {
    const deadline = Date.now() + TEST_OBJECT_WAIT_MS;
    for (;;) {
      const keys = await keysOf();
      if (keys.length > 0 || Date.now() > deadline) return keys;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }

  async function turn(value: "on" | "off"): Promise<void> {
    await runInstallCli(
      "cli-install-cloud-data-server",
      ["--ephemeral", "--cost-report", value],
      options.paths,
      options.session(),
    );
  }

  return {
    defineBaseline(): void {
      it("records whether the cloud data server and its cost report exist before the install", async () => {
        const lambda = new LambdaClient({ region: REGION });
        let cold = false;
        try {
          await lambda.send(
            new GetFunctionConfigurationCommand({
              FunctionName: `${STACK_PREFIX}-app-cloud-data-server-api`,
            }),
          );
        } catch (err) {
          if ((err as { name?: string }).name !== "ResourceNotFoundException") throw err;
          cold = true;
        }
        baseline = { cold, report: (await state()).report };
        console.log(
          `[e2e-aws] cost report before the install: ${baseline.report ? "on" : "off"}` +
            (cold ? " (cold install)" : ""),
        );
      });
    },

    defineAfterInstall(): void {
      it("starts a cold install without a cost report or billing bucket, and keeps a warm stack's switch (CLOUD-SETUP-200, CLOUD-SETUP-201)", async () => {
        expect(baseline, "the baseline step ran").not.toBeNull();
        const after = await state();
        if (baseline!.cold) {
          expect(after.report).toBe(false);
          expect(after.bucket).toBe(false);
        } else {
          expect(after.report).toBe(baseline!.report);
          if (after.report) expect(after.bucket).toBe(true);
        }
      });

      it.runIf(TEARDOWN === "all")(
        "turns the cost report on, off and on again, and keeps the bucket's files at each turn (CLOUD-SETUP-202, CLOUD-SETUP-204, CLOUD-SETUP-206)",
        async () => {
          if (!(await state()).report) {
            await turn("on");
            const on = await state();
            expect(on.report).toBe(true);
            expect(on.bucket).toBe(true);
          }
          const written = await keysOnceWritten();
          expect(
            written.length,
            "AWS wrote its test object into the billing bucket",
          ).toBeGreaterThan(0);

          await turn("off");
          const off = await state();
          expect(off.report).toBe(false);
          expect(off.bucket).toBe(true);
          expect(off.keys).toEqual(expect.arrayContaining(written));

          await turn("on");
          const again = await state();
          expect(again.report).toBe(true);
          expect(again.bucket).toBe(true);
          expect(again.keys).toEqual(expect.arrayContaining(written));
        },
        CYCLE_TIMEOUT_MS,
      );
    },
  };
}
