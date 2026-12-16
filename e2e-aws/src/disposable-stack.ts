/**
 * The one rule that keeps the cloud suites and commands off a live deployment.
 *
 * The test profile counts every stack whose prefix does not start with
 * `sktest` as live, and a Starkeep configuration on this computer names the
 * operator's own deployments. Each entry point that can change a stack calls
 * {@link refuseUnlessDisposable} first: before its first AWS call, before it
 * takes the prefix's run lock, and before it writes the prefix's run state.
 */
import { liveDeployments, type LiveDeployment } from "./region.js";

/**
 * Why a suite may not change a stack for good, or null for a disposable test
 * stack. A stack is disposable when its prefix starts with `sktest`, no
 * deployment on this computer has the prefix, and its database has no deletion
 * protection, which the cloud data server's install gives to every real one
 * (`scripts/teardown-cloud-data-server.sh` goes by the same rule). Without
 * `cluster`, the check reads the prefix alone and needs no request to AWS.
 */
export function whyNotDisposable(
  prefix: string,
  live: readonly LiveDeployment[],
  cluster?: { deletionProtectionEnabled?: boolean; tags?: Record<string, string> },
): string | null {
  if (!prefix.startsWith("sktest"))
    return `${prefix} is no test stack: its prefix does not start with "sktest".`;
  const owner = live.find((d) => d.stackPrefix === prefix);
  if (owner) return `${prefix} is the deployment that ${owner.configPath} names.`;
  if (!cluster) return null;
  if (cluster.deletionProtectionEnabled !== false)
    return `${prefix}'s database has deletion protection, so it may hold real data.`;
  const stack = cluster.tags?.["starkeep:stackPrefix"];
  if (stack !== prefix) return `The database belongs to ${stack ?? "no stack"}, not to ${prefix}.`;
  return null;
}

/** The message of a refused run, so every entry point stops with the same words. */
export function refusalMessage(reason: string): string {
  return `This suite changes a disposable test stack alone. ${reason}`;
}

/**
 * Throw unless `prefix` names a disposable test stack. The check reads the
 * prefix and the configurations on this computer alone, so it makes no request
 * to AWS and writes nothing.
 */
export function refuseUnlessDisposable(
  prefix: string,
  live: readonly LiveDeployment[] = liveDeployments(),
): void {
  const reason = whyNotDisposable(prefix, live);
  if (reason) throw new Error(refusalMessage(reason));
}
