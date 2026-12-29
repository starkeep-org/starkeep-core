/**
 * What a bootstrap stack's boundaries admit beyond its version (STA-353).
 *
 * The stack names its capabilities in a parameter that the installer reads
 * through Manager, as it reads the version. A platform update builds a
 * feature's resources only when the stack names that feature, so a platform
 * update against an older bootstrap succeeds without the feature instead of
 * failing inside Pulumi. A linear version cannot carry this: version 1 stays
 * at 1 until the storage cleanup runs, whatever else an update adds.
 *
 * - `push`: the foundational boundary admits the notice authorizer, the
 *   publisher's topics and `iot:DescribeEndpoint`.
 * - `connect`: the foundational boundary admits API Gateway's domain names,
 *   for the consent pages' address `connect.<domain>` (STA-300).
 * - `auth`: the foundational boundary admits the addresses of a user pool, for
 *   the sign-in page's address `auth.<domain>` (STA-300).
 */
export const BOOTSTRAP_CAPABILITIES = ["push", "connect", "auth"] as const;

export type BootstrapCapability = (typeof BOOTSTRAP_CAPABILITIES)[number];

/** The parameter that holds the stack's capabilities. The stack owns it. */
export function bootstrapCapabilitiesParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/platform/bootstrap-capabilities`;
}

/** The capabilities a parameter value names, comma-separated. A missing parameter names none. */
export function parseBootstrapCapabilities(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== ""),
  );
}
