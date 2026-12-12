/**
 * The version of the bootstrap template, which the stack reports in its
 * `BootstrapVersion` output and in a parameter that an admin's sign-in reads
 * through Manager (STA-295). A stack from before version numbers counts as 0.
 *
 * Both versions render from one checkout. A cloud that still keeps its files
 * under `shared/` needs version 1, which allows both prefixes; `starkeep
 * update --bootstrap` moves the stack to version 2 after the cleanup.
 */
export const BOOTSTRAP_VERSION = {
  /** Each per-user boundary allows `common-data/` and `shared/`. */
  bothPrefixes: 1,
  /** Each per-user boundary allows `common-data/` alone. A new stack starts here. */
  commonDataOnly: 2,
} as const;

export type BootstrapVersion = (typeof BOOTSTRAP_VERSION)[keyof typeof BOOTSTRAP_VERSION];

/**
 * The version an existing stack's template renders, from the version the stack
 * reports and whether the cloud's cleanup of `shared/` ran. An update never
 * lowers it, and a stack that reports none may still serve files under
 * `shared/`.
 */
export function bootstrapVersionForUpdate(
  reported: string | undefined,
  cleanedUp = false,
): BootstrapVersion {
  return cleanedUp || Number(reported) >= BOOTSTRAP_VERSION.commonDataOnly
    ? BOOTSTRAP_VERSION.commonDataOnly
    : BOOTSTRAP_VERSION.bothPrefixes;
}

/** The parameter that holds the stack's version. The stack owns it. */
export function bootstrapVersionParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/platform/bootstrap-version`;
}

/** The common-data prefixes that a version's per-user boundaries allow. */
export function commonDataPrefixes(version: BootstrapVersion): string[] {
  return version === BOOTSTRAP_VERSION.bothPrefixes ? ["common-data", "shared"] : ["common-data"];
}
