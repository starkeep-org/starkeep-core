/**
 * The conditions that a stack on release 1's layout meets, as the upgrade
 * suite's first step ("finds the stack on release 1's layout") checks them,
 * and the checkout of release 1 that the upgrade suite and the preparation
 * (`release-1-stack.ts`) run.
 *
 * Both callers judge the stack with {@link release1LayoutProblems}, so a
 * preparation that says "ready" means that the suite's first step finds the
 * same stack.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { COMMON_DATA_KEY_PREFIX } from "@starkeep/protocol-primitives";
import { readBootstrapStack } from "./bootstrap-stack.js";
import { adminSql } from "./cloud-database.js";
import { readConfig, type RunPaths } from "./run-state.js";

/** What the checks read from a stack. Each read runs only when the earlier checks need it. */
export interface Release1LayoutReads {
  readonly stackPrefix: string;
  /** Whether the stack's bootstrap stack exists. */
  hasBootstrapStack(): Promise<boolean>;
  /** The gateway address that the saved configuration names. */
  gatewayUrl(): string | undefined;
  /** The sync protocol version that the cloud's `/health` answers. */
  syncProtocolVersion(): Promise<number | undefined>;
  /** How many objects the bucket holds under the common data layout's prefix. */
  objectsUnderNewLayout(): Promise<number>;
  /** The IDs in the cloud database's migration ledger. */
  migrationLedger(): Promise<string[]>;
}

/**
 * Each condition of release 1's layout that the stack fails, in words. An
 * empty list means that the upgrade suite can start on the stack. A stack
 * without a cloud fails before any read of the cloud itself.
 */
export async function release1LayoutProblems(reads: Release1LayoutReads): Promise<string[]> {
  const problems: string[] = [];
  if (!(await reads.hasBootstrapStack()))
    problems.push(`${reads.stackPrefix} has no bootstrap stack.`);
  if (!reads.gatewayUrl())
    problems.push(`The saved configuration of ${reads.stackPrefix} names no gateway address.`);
  if (problems.length) return problems;

  const version = await reads.syncProtocolVersion();
  if (version !== 1)
    problems.push(`The cloud answers sync protocol version ${version ?? "(none)"}, not 1.`);
  const objects = await reads.objectsUnderNewLayout();
  if (objects !== 0)
    problems.push(
      `The bucket holds objects under ${COMMON_DATA_KEY_PREFIX}, the common data layout's prefix.`,
    );
  const ledger = await reads.migrationLedger();
  if (ledger.length !== 1 || ledger[0] !== "0001_baseline")
    problems.push(
      `The migration ledger holds ${ledger.join(", ") || "nothing"}, not 0001_baseline alone.`,
    );
  return problems;
}

/** The reads of {@link release1LayoutProblems} on a real stack, with the operator's credentials. */
export function awsRelease1LayoutReads(
  paths: RunPaths,
  region: string,
  stackPrefix: string,
): Release1LayoutReads {
  const config = () => readConfig(paths);
  return {
    stackPrefix,
    hasBootstrapStack: async () =>
      (await readBootstrapStack({ stackPrefix, region })) !== undefined,
    gatewayUrl: () => config()?.apiGatewayUrl,
    syncProtocolVersion: async () => {
      const health = (await (await fetch(`${config()!.apiGatewayUrl}/health`)).json()) as {
        syncProtocolVersion?: number;
      };
      return health.syncProtocolVersion;
    },
    objectsUnderNewLayout: async () => {
      const page = await new S3Client({ region }).send(
        new ListObjectsV2Command({
          Bucket: config()!.s3Bucket!,
          Prefix: COMMON_DATA_KEY_PREFIX,
          MaxKeys: 1,
        }),
      );
      return page.KeyCount ?? 0;
    },
    migrationLedger: async () => {
      const sql = adminSql(config()!.auroraEndpoint!, region);
      const rows = await sql<{ id: string }>(
        "SELECT id FROM platform.schema_migrations ORDER BY id",
      );
      return rows.map((row) => row.id);
    },
  };
}

/**
 * The checkout of release 1 that `STARKEEP_AWS_RELEASE_1_DIR` names, resolved
 * against the repository root. Throws when the folder holds no Starkeep
 * checkout.
 */
export function release1Checkout(dir: string | undefined, repoRoot: string): string {
  if (!dir) {
    throw new Error(
      "STARKEEP_AWS_RELEASE_1_DIR is not set. Name an installed and built checkout of release 1.",
    );
  }
  const release1 = resolve(repoRoot, dir);
  if (!existsSync(join(release1, "apps/local-data-server/server.ts"))) {
    throw new Error(`STARKEEP_AWS_RELEASE_1_DIR=${dir} holds no Starkeep checkout.`);
  }
  return release1;
}
