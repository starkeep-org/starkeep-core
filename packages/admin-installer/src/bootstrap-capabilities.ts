/**
 * What the bootstrap stack's boundaries admit beyond its version (STA-353).
 *
 * The stack owns a parameter that names its capabilities, such as `push`.
 * Manager reads it, as it reads the version, so the install builds a
 * feature's resources only when the boundary admits them. A stack from before
 * the parameter names none, and the install deploys without the feature.
 */
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import {
  bootstrapCapabilitiesParameterName,
  parseBootstrapCapabilities,
} from "@starkeep/aws-bootstrap";
import { ssmClient, type PlatformRecordOptions } from "./deployed-source";

/** The stack's capabilities. A stack without the parameter has none. */
export async function readBootstrapCapabilities(opts: PlatformRecordOptions): Promise<Set<string>> {
  try {
    const res = await ssmClient(opts).send(
      new GetParameterCommand({ Name: bootstrapCapabilitiesParameterName(opts.stackPrefix) }),
    );
    return parseBootstrapCapabilities(res.Parameter?.Value);
  } catch (err) {
    if ((err as { name?: string }).name === "ParameterNotFound") return new Set();
    throw err;
  }
}

/** The line an install prints when the bootstrap does not admit push sync. */
export const PUSH_NEEDS_BOOTSTRAP_NOTE =
  "This deployment's bootstrap predates push sync, so devices keep syncing on their timers. " +
  "Run `starkeep update --platform --bootstrap`, then update the platform again, to add it.";
