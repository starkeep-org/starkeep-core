/**
 * Install (or re-install / update) the cloud-data-server built-in app.
 *
 * Runs the installer's `install-cloud-data-server` operation as a detached
 * process (`run-operation`) and streams its output to the browser via SSE
 * (see `lib/install-stream.ts`). Running Pulumi out-of-process keeps `@pulumi/*`
 * (and the rest of the installer source tree) out of admin-web's dev bundle —
 * the dev server was OOMing because the bundler kept those module graphs hot.
 * Running it detached keeps it alive through admin-web restarts, which this
 * very install causes by rebuilding `@starkeep/protocol-primitives`.
 *
 * Request body: { reattach?, resumeFrom?, costReport? }. `costReport` ("on" or
 * "off") is the Costs section's "Cost report" switch; every other caller sends
 * none, so the install keeps the switch as it stands. A `costReport` change
 * never follows another caller's run, because that run carries no
 * `costReport` and would end in a false success: while any cloud data server
 * update runs, the route answers 409 (CLOUD-SETUP-209). A reattach still
 * follows the switch's own run. The route mints the signed-in admin's
 * credentials itself (`lib/admin-auth.ts`).
 *
 * Response: text/event-stream
 *   data:  <stdout/stderr line>
 *   event: done   data: { apiGatewayUrl, apiGatewayId, authorizerId,
 *                          sessionAuthorizerId, originAuthorizerId,
 *                          delegatedAuthorizerId,
 *                         bucketName, region, auroraHostname }
 *   event: error  data: { message: string, code?: "EXPIRED_TOKEN" | ... }
 *
 * Structured error codes let the client distinguish recoverable failures
 * (e.g. the Cognito-minted STS session expired mid-install) from generic
 * installer errors, so the UI can route the user to the right remedy
 * rather than dumping a stack trace.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { starkeepDir } from "@starkeep/app-client";
import { REPO_ROOT } from "@starkeep/operator/commands";
import {
  busySlotRefusal,
  operationCommand,
  PLATFORM_RUN_OWNERS,
  RUN_SLOTS,
} from "@starkeep/operator/operation-runs";
import { getRegion } from "../lib/cloud-config";
import { installStream } from "../lib/install-stream";
import { installerEnv } from "@starkeep/admin-installer/aws-env";
import { requireAdmin } from "../lib/admin-auth";

const STARKEEP_DIR = starkeepDir();
const CONFIG_PATH = join(STARKEEP_DIR, "config.json");

// Flip to true to re-enable the iam-permission-tests POC capture:
//   - sets PULUMI_OPTION_VERBOSE=9 + LOGTOSTDERR + LOGFLOW and TF_LOG=DEBUG so
//     pulumi-aws emits its full HTTP trace on stderr;
//   - sets IAM_SDK_TRACE_PATH so the Node-side @aws-sdk wrapper appends to a
//     parallel sdk.trace file;
//   - copies the run's full output to cds-install.trace when it ends.
// Off by default — install logs stay quiet. Pairs with the matching flag
// in packages/admin-installer/src/compute-stack.ts.
const PULUMI_VERBOSE_TRACE = false;

interface StarkeepConfig {
  userPoolId: string;
  apiGatewayUrl?: string;
  publicBaseUrl?: string;
  cloudfrontDomain?: string;
  customDomainStatus?: unknown;
  apiGatewayId?: string;
  apiGatewayExecutionArn?: string;
  authorizerId?: string;
  sessionAuthorizerId?: string;
  originAuthorizerId?: string;
  delegatedAuthorizerId?: string;
  s3Bucket?: string;
  auroraEndpoint?: string;
}

export async function POST(req: Request) {
  const body = (await req.json()) as {
    reattach?: boolean;
    resumeFrom?: string;
    costReport?: unknown;
  };
  if ("costReport" in body && body.costReport !== "on" && body.costReport !== "off") {
    return Response.json({ error: "costReport must be on or off." }, { status: 400 });
  }
  const costReport = body.costReport as "on" | "off" | undefined;
  const slot = RUN_SLOTS["install-cloud-data-server"];
  if (costReport && body.reattach !== true) {
    const busy = busySlotRefusal(slot);
    if (busy) return Response.json({ error: busy }, { status: 409 });
  }

  // A reconnect only follows a run, so it needs no sign-in. Anything that may
  // start a run mints the admin's credentials here, on the server.
  const admin = body.reattach === true ? null : await requireAdmin();
  if (admin instanceof Response) return admin;

  if (!existsSync(CONFIG_PATH)) {
    return new Response(JSON.stringify({ error: `~/.starkeep/config.json not found` }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const preConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as StarkeepConfig;

  if (!preConfig.userPoolId) {
    return new Response(
      JSON.stringify({
        error:
          "~/.starkeep/config.json has no userPoolId — complete the wizard's Stack outputs step first",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  const region = getRegion(preConfig);

  // iam-permission-tests POC capture — gated by PULUMI_VERBOSE_TRACE above:
  //   - cds-install.trace: pulumi-aws HTTP traffic (via PULUMI_OPTION_*)
  //   - cds-install.sdk.trace: Node-side @aws-sdk client calls made by the
  //     installer itself (IAM CreateRole, STS AssumeRole, DSQL signer, …)
  const traceFilePath = join(STARKEEP_DIR, "cds-install.trace");
  const sdkTraceFilePath = join(STARKEEP_DIR, "cds-install.sdk.trace");

  const spawnEnv = {
    ...(admin
      ? installerEnv(
          {
            accessKeyId: admin.stsCredentials.accessKeyId,
            secretAccessKey: admin.stsCredentials.secretAccessKey,
            sessionToken: admin.stsCredentials.sessionToken,
          },
          region,
        )
      : {}),
    ...(PULUMI_VERBOSE_TRACE
      ? {
          TF_LOG: "DEBUG",
          PULUMI_OPTION_LOGFLOW: "true",
          PULUMI_OPTION_LOGTOSTDERR: "true",
          PULUMI_OPTION_VERBOSE: "9",
          IAM_SDK_TRACE_PATH: sdkTraceFilePath,
        }
      : {}),
  };

  return installStream({
    key: slot,
    // The CLI names the same owner, so either tool follows the other's run.
    owner: PLATFORM_RUN_OWNERS.installCloudDataServer,
    noun: "install",
    ...operationCommand("install-cloud-data-server", costReport ? { costReport } : {}),
    cwd: REPO_ROOT,
    env: spawnEnv,
    reattach: body.reattach === true,
    ...(typeof body.resumeFrom === "string" ? { resumeFrom: body.resumeFrom } : {}),
    ...(PULUMI_VERBOSE_TRACE ? { copyLogTo: traceFilePath } : {}),
    failureMessage: (code) => `Installer exited with code ${code}`,
    onSuccess: () => {
      // NB: this pass rewrites ~/.starkeep/config.json with the new
      // apiGatewayUrl / S3 / DSQL outputs, which the local-data-server only
      // reads at boot — so the daemon needs a restart to pick up the new
      // cloud. That restart is deliberately NOT done here: this is only the
      // first of two deploy passes (cloud-data-server, then Drive), and
      // bouncing the daemon mid-deploy both raced with pass 2's auth refresh
      // and booted the daemon against a half-provisioned cloud. The wizard
      // fires a single restart via /api/exec/daemon after the final pass.
      try {
        const post = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as StarkeepConfig;
        return {
          event: "done",
          data: {
            apiGatewayUrl: post.apiGatewayUrl,
            publicBaseUrl: post.publicBaseUrl,
            cloudfrontDomain: post.cloudfrontDomain,
            customDomainStatus: post.customDomainStatus,
            apiGatewayId: post.apiGatewayId,
            apiGatewayExecutionArn: post.apiGatewayExecutionArn,
            authorizerId: post.authorizerId,
            sessionAuthorizerId: post.sessionAuthorizerId,
            originAuthorizerId: post.originAuthorizerId,
            delegatedAuthorizerId: post.delegatedAuthorizerId,
            bucketName: post.s3Bucket,
            auroraHostname: post.auroraEndpoint,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          event: "error",
          data: { message: `Install completed but reading outputs failed: ${msg}` },
        };
      }
    },
  });
}
