/**
 * Calls `function.ts` once in a test cloud and deletes the function again, also
 * after a failure. The caller holds the run lock and has checked that the cloud
 * is a test cloud (`onTestCloud`). The call changes no role and no policy.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  InvokeCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { build } from "esbuild";
import type { GroupSessionResult, SessionInput, SessionResult } from "./function.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export async function bundleSessionFunction(): Promise<Uint8Array> {
  const folder = mkdtempSync(join(tmpdir(), "shared-files-session-"));
  try {
    await build({
      entryPoints: [join(HERE, "function.ts")],
      bundle: true,
      platform: "node",
      target: "node24",
      format: "cjs",
      outfile: join(folder, "function.js"),
      external: ["pg-native"],
      logLevel: "error",
    });
    execFileSync("zip", ["-q", "-j", "function.zip", "function.js"], { cwd: folder });
    return readFileSync(join(folder, "function.zip"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What the session for the files of all users may do, by place. */
export const trySession = (stackPrefix: string, accountId: string, input: SessionInput) =>
  callFunction<SessionResult>(stackPrefix, accountId, input);

/** What the session for the files of a group and the one of the cleanup may do, by place. */
export const tryGroupSessions = (
  stackPrefix: string,
  accountId: string,
  input: SessionInput & { otherGroup: string },
) => callFunction<GroupSessionResult>(stackPrefix, accountId, input);

async function callFunction<T>(
  stackPrefix: string,
  accountId: string,
  input: SessionInput,
): Promise<T> {
  const lambda = new LambdaClient({ region: input.region });
  // The role may write the logs of functions with this start of the name.
  const FunctionName = `${stackPrefix}-app-cloud-data-server-files-proof`;
  try {
    await lambda.send(
      new CreateFunctionCommand({
        FunctionName,
        Role: `arn:aws:iam::${accountId}:role/${stackPrefix}-app-cloud-data-server-role`,
        Runtime: "nodejs24.x",
        Handler: "function.handler",
        Code: { ZipFile: await bundleSessionFunction() },
        MemorySize: 512,
        Timeout: 60,
      }),
    );
    await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 60 }, { FunctionName });
    const answer = await lambda.send(
      new InvokeCommand({ FunctionName, Payload: JSON.stringify(input) }),
    );
    const text = Buffer.from(answer.Payload ?? []).toString("utf-8");
    if (answer.FunctionError) throw new Error(`The function failed: ${text}`);
    return JSON.parse(text) as T;
  } finally {
    await lambda.send(new DeleteFunctionCommand({ FunctionName })).catch((err: Error) => {
      if (err.name !== "ResourceNotFoundException") throw err;
    });
  }
}
