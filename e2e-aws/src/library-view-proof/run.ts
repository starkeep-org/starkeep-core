/**
 * Proves on a test cloud that an AWS session can open another member's library
 * for reading alone (STA-461):
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest95 \
 *   pnpm --filter @starkeep/e2e-aws library-view-proof
 * ```
 *
 * The cloud needs Probe, and files of two members. The command creates one
 * function with the role of the cloud data server, calls it once, prints what
 * AWS and the database allowed, and deletes the function again, also after a
 * failure. It adds one app file and one database function for the attempts and
 * removes them too. It changes no role and no policy.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  InvokeCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import {
  DeleteObjectCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { build } from "esbuild";
import { appPgRole } from "../../../packages/admin-installer/src/cloud-app-tables.js";
import { adminSql } from "../cloud-database.js";
import { refusalMessage, refuseUnlessDisposable, whyNotDisposable } from "../disposable-stack.js";
import { AWS_TESTS_ENABLED, REGION, STACK_PREFIX } from "../env.js";
import { liveDeployments } from "../region.js";
import { acquireRunLock, readConfig, releaseRunLock, runPaths } from "../run-state.js";
import { stackDatabase } from "../stack-database.js";
import type { ProofInput, ProofResult } from "./function.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const APP_ID = "probe";
const WRITING_FUNCTION = "app_data.library_view_proof";

/** The operator's own test clouds. The command refuses every other prefix. */
const PREFIXES = ["sktest", "sktest95"];

export function refuseOtherPrefixes(prefix: string): void {
  if (!PREFIXES.includes(prefix)) {
    throw new Error(refusalMessage(`${prefix} is none of ${PREFIXES.join(" and ")}.`));
  }
  refuseUnlessDisposable(prefix);
}

/** Two members with pictures: the one with the most is the owner. */
export function twoMembers(keys: readonly string[]): {
  owner: string;
  ownerFile: string;
  stranger: string;
  strangerFile: string;
} {
  const files = new Map<string, string[]>();
  for (const key of keys) {
    const member = /^common-data\/([^/]+)\/image\/./.exec(key)?.[1];
    if (member) files.set(member, [...(files.get(member) ?? []), key]);
  }
  const [owner, stranger] = [...files].sort((a, b) => b[1].length - a[1].length);
  if (!owner || !stranger) throw new Error("The test cloud needs pictures of two members.");
  return {
    owner: owner[0],
    ownerFile: owner[1][0]!,
    stranger: stranger[0],
    strangerFile: stranger[1][0]!,
  };
}

async function bundle(): Promise<Uint8Array> {
  const folder = mkdtempSync(join(tmpdir(), "library-view-proof-"));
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

function print(result: ProofResult): void {
  console.log(
    `\nSession policy: ${result.policyCharacters} characters, ` +
      `${result.packedPolicySize}% of the packed size limit\n`,
  );
  console.log("| Files | Session of today | Session of a view |\n| --- | --- | --- |");
  for (const a of result.files) console.log(`| ${a.what} | ${a.today} | ${a.view} |`);
  console.log(
    "\n| Statement, session of a view | Plain | Read-only transaction | Read-only connection |\n| --- | --- | --- | --- |",
  );
  for (const s of result.statements)
    console.log(`| ${s.what} | ${s.plain} | ${s.transaction} | ${s.connection} |`);
  console.log("\n| Way out of read-only | Answer |\n| --- | --- |");
  for (const e of result.escapes) console.log(`| ${e.what} | ${e.answer} |`);
  console.log(`\nSetting while the connection opens: ${result.startupOption}`);
  console.log("\n| Time per read | Median ms | p95 ms | Reads |\n| --- | --- | --- | --- |");
  for (const [way, t] of Object.entries(result.milliseconds))
    console.log(`| ${way} | ${t.median} | ${t.p95} | ${t.reads} |`);
}

async function prove(): Promise<void> {
  const paths = runPaths(STACK_PREFIX);
  const config = readConfig(paths);
  const { auroraEndpoint, s3Bucket, accountId } = (config ?? {}) as {
    auroraEndpoint?: string;
    s3Bucket?: string;
    accountId?: string;
  };
  if (!auroraEndpoint || !s3Bucket || !accountId) {
    throw new Error(`${paths.configPath} names no cloud. Install the cloud data server first.`);
  }
  const database = await stackDatabase(STACK_PREFIX, REGION);
  if (!database) throw new Error(`${STACK_PREFIX} has no database in ${REGION}.`);
  const reason = whyNotDisposable(STACK_PREFIX, liveDeployments(), database);
  if (reason) throw new Error(refusalMessage(reason));
  if (!auroraEndpoint.startsWith(`${database.identifier}.`)) {
    throw new Error(`${paths.configPath} names another database than ${STACK_PREFIX}'s own.`);
  }

  const s3 = new S3Client({ region: REGION });
  const lambda = new LambdaClient({ region: REGION });
  const sql = adminSql(auroraEndpoint, REGION);
  const keys: string[] = [];
  const pages = paginateListObjectsV2({ client: s3 }, { Bucket: s3Bucket, Prefix: "common-data/" });
  for await (const page of pages) keys.push(...(page.Contents ?? []).map((o) => o.Key!));
  const members = twoMembers(keys);
  const newFile = (session: string) =>
    `common-data/${members.owner}/image/library-view-proof-${session}`;
  const role = appPgRole(STACK_PREFIX, APP_ID);
  const table = `app_data.${APP_ID}__probe_notes`;
  // The role may write the logs of functions with this start of the name.
  const FunctionName = `${STACK_PREFIX}-app-cloud-data-server-view-proof`;
  const input: ProofInput = {
    region: REGION,
    roleArn: `arn:aws:iam::${accountId}:role/${STACK_PREFIX}-app-${APP_ID}-role`,
    clusterArn: `arn:aws:dsql:${REGION}:${accountId}:cluster/${database.identifier}`,
    databaseHost: auroraEndpoint,
    databaseUser: role,
    bucket: s3Bucket,
    ...members,
    newOwnerFiles: { today: newFile("today"), view: newFile("view") },
    ownerAppFile: `apps/${APP_ID}/${members.owner}/library-view-proof/file`,
    table,
    writingFunction: WRITING_FUNCTION,
    readsPerWay: 100,
  };

  const cleanUp = async (): Promise<void> => {
    const added = [input.ownerAppFile, input.newOwnerFiles.today, input.newOwnerFiles.view];
    const results = await Promise.allSettled([
      lambda.send(new DeleteFunctionCommand({ FunctionName })).catch((err: Error) => {
        if (err.name !== "ResourceNotFoundException") throw err;
      }),
      ...added.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key }))),
      sql(`DROP FUNCTION IF EXISTS ${WRITING_FUNCTION}()`),
    ]);
    const failed = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
    if (failed.length) throw new Error(`The clean-up left something behind: ${failed.join("; ")}`);
    console.log(`Removed ${FunctionName}, the app file and the database function.`);
  };
  const stop = () => {
    void cleanUp()
      .catch((err) => console.error(err))
      .finally(() => {
        releaseRunLock(paths);
        process.exit(130);
      });
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);

  try {
    const ZipFile = await bundle();
    await s3.send(
      new PutObjectCommand({ Bucket: s3Bucket, Key: input.ownerAppFile, Body: "proof" }),
    );
    await sql(
      `CREATE OR REPLACE FUNCTION ${WRITING_FUNCTION}() RETURNS integer LANGUAGE sql VOLATILE
       AS 'DELETE FROM ${table} WHERE false; SELECT 1'`,
    );
    await sql(`GRANT EXECUTE ON FUNCTION ${WRITING_FUNCTION}() TO "${role}"`);
    await lambda.send(
      new CreateFunctionCommand({
        FunctionName,
        Role: `arn:aws:iam::${accountId}:role/${STACK_PREFIX}-app-cloud-data-server-role`,
        Runtime: "nodejs24.x",
        Handler: "function.handler",
        Code: { ZipFile },
        MemorySize: 512,
        Timeout: 120,
      }),
    );
    await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 60 }, { FunctionName });
    const answer = await lambda.send(
      new InvokeCommand({ FunctionName, Payload: JSON.stringify(input) }),
    );
    const text = Buffer.from(answer.Payload ?? []).toString("utf-8");
    if (answer.FunctionError) throw new Error(`The function failed: ${text}`);
    print(JSON.parse(text) as ProofResult);
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    await cleanUp();
  }
}

async function main(): Promise<void> {
  if (!AWS_TESTS_ENABLED) throw new Error("Set STARKEEP_AWS_TESTS=1 to run the proof.");
  refuseOtherPrefixes(STACK_PREFIX);
  const paths = runPaths(STACK_PREFIX);
  const takeover = acquireRunLock(paths, REPO_ROOT);
  if (takeover) console.log(takeover);
  try {
    await prove();
  } finally {
    releaseRunLock(paths);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
