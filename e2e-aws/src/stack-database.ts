/**
 * The cloud database of a stack, as the teardown scripts find it: the Aurora
 * DSQL cluster tagged `starkeep:appId=cloud-data-server` and
 * `starkeep:stackPrefix=<prefix>`, read with the operator's own credentials
 * through the AWS CLI. The facts feed `whyNotDisposable`, whose deletion
 * protection check refuses every live cloud, also one whose prefix starts with
 * `sktest` and that no configuration on this computer names.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface StackDatabase {
  readonly identifier: string;
  readonly deletionProtectionEnabled?: boolean;
  readonly tags: Record<string, string>;
}

/** One AWS CLI call's JSON answer. */
export type AwsJson = (args: readonly string[]) => Promise<unknown>;

const awsCli: AwsJson = async (args) => {
  const { stdout } = await promisify(execFile)("aws", [...args, "--output", "json"], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout) as unknown;
};

/**
 * The stack's database, or undefined when the stack has none yet. Two clusters
 * can carry one stack's tags, such as a leftover beside the cloud's own. One
 * without deletion protection never hides one that has it.
 */
export async function stackDatabase(
  stackPrefix: string,
  region: string,
  aws: AwsJson = awsCli,
): Promise<StackDatabase | undefined> {
  const { clusters = [] } = (await aws(["dsql", "list-clusters", "--region", region])) as {
    clusters?: Array<{ identifier: string; arn: string }>;
  };
  let unprotected: StackDatabase | undefined;
  for (const cluster of clusters) {
    const { tags = {} } = (await aws([
      "dsql",
      "list-tags-for-resource",
      "--resource-arn",
      cluster.arn,
      "--region",
      region,
    ])) as { tags?: Record<string, string> };
    if (tags["starkeep:appId"] !== "cloud-data-server") continue;
    if (tags["starkeep:stackPrefix"] !== stackPrefix) continue;
    const details = (await aws([
      "dsql",
      "get-cluster",
      "--identifier",
      cluster.identifier,
      "--region",
      region,
    ])) as { deletionProtectionEnabled?: boolean };
    const database: StackDatabase = {
      identifier: cluster.identifier,
      ...(details.deletionProtectionEnabled === undefined
        ? {}
        : { deletionProtectionEnabled: details.deletionProtectionEnabled }),
      tags,
    };
    if (database.deletionProtectionEnabled !== false) return database;
    unprotected ??= database;
  }
  return unprotected;
}
