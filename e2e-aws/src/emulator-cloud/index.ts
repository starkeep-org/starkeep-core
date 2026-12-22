/**
 * A disposable test cloud prepared for Android emulators: what the preparation
 * recorded, and the check that the cloud still runs the build it deployed.
 *
 * The preparation (`app-cloud-run.ts install --emulators`) deploys the build of
 * `bundle.ts` and writes `emulators.json` in the prefix's run-state folder. The
 * next ordinary update deploys the ordinary build again, and the cloud then
 * refuses emulators, so the file alone proves nothing: {@link emulatorCloud}
 * compares its hash with the code that the cloud's broker runs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GetFunctionConfigurationCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { RunPaths } from "../run-state.js";

/** What the preparation recorded. */
export interface EmulatorCloudRecord {
  readonly stackPrefix: string;
  /** Base64 SHA-256 of the build the preparation deployed. */
  readonly bundleSha256: string;
  /** The cloud's address, where a phone signs in. */
  readonly publicBaseUrl: string;
  readonly preparedAt: string;
}

export function emulatorsFile(paths: Pick<RunPaths, "dataDir">): string {
  return join(paths.dataDir, "emulators.json");
}

export function writeEmulatorCloudRecord(
  paths: Pick<RunPaths, "dataDir">,
  record: EmulatorCloudRecord,
): void {
  writeFileSync(emulatorsFile(paths), `${JSON.stringify(record, null, 2)}\n`);
}

/** The preparation's record, which an install just wrote. */
export function readEmulatorCloudRecord(paths: Pick<RunPaths, "dataDir">): EmulatorCloudRecord {
  return JSON.parse(readFileSync(emulatorsFile(paths), "utf-8")) as EmulatorCloudRecord;
}

/** The broker's function, whose code the preparation replaced. */
export function brokerFunctionName(stackPrefix: string): string {
  return `${stackPrefix}-app-cloud-data-server-api`;
}

/** The deployed broker's `CodeSha256`, read with the operator's own credentials. */
export type DeployedCodeSha = (stackPrefix: string, region: string) => Promise<string | undefined>;

export const deployedCodeSha: DeployedCodeSha = async (stackPrefix, region) => {
  const fn = await new LambdaClient({ region }).send(
    new GetFunctionConfigurationCommand({ FunctionName: brokerFunctionName(stackPrefix) }),
  );
  return fn.CodeSha256;
};

/** The command that prepares the prefix's test cloud for emulators. */
export function preparationCommand(stackPrefix: string): string {
  return (
    `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=${stackPrefix} ` +
    "pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <app> --emulators"
  );
}

/**
 * The prepared test cloud of `stackPrefix`, or an error that names the
 * missing preparation: no `emulators.json`, or a broker that runs other code
 * than the build the file records, as after an ordinary update.
 */
export async function emulatorCloud(
  paths: Pick<RunPaths, "dataDir">,
  stackPrefix: string,
  region: string,
  readSha: DeployedCodeSha = deployedCodeSha,
): Promise<EmulatorCloudRecord> {
  const missing = (why: string) =>
    new Error(
      `This test cloud is not prepared for emulators: ${why}. Run ${preparationCommand(stackPrefix)}`,
    );
  const file = emulatorsFile(paths);
  if (!existsSync(file)) throw missing(`${file} does not exist`);
  const record = readEmulatorCloudRecord(paths);
  if (record.stackPrefix !== stackPrefix) {
    throw missing(`${file} names ${record.stackPrefix}`);
  }
  const deployed = await readSha(stackPrefix, region);
  if (deployed !== record.bundleSha256) {
    throw missing(
      "the cloud runs another build of the cloud data server than the preparation deployed",
    );
  }
  return record;
}
