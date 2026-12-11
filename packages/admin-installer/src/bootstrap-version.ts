/**
 * The bootstrap stack's version, and the refusal of a stack older than this
 * checkout's code needs (STA-295, R25, R26).
 *
 * The stack owns a parameter that holds its version. Manager reads it, so any
 * admin's sign-in learns the version without credentials for the AWS account,
 * also after another admin updated the stack from another computer.
 */
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { BOOTSTRAP_VERSION, bootstrapVersionParameterName } from "@starkeep/aws-bootstrap";
import { ssmClient, type PlatformRecordOptions } from "./deployed-source";

/**
 * The version this checkout's code needs: the first whose boundaries allow
 * `common-data/` and the verbs that move the objects there.
 */
export const REQUIRED_BOOTSTRAP_VERSION: number = BOOTSTRAP_VERSION.bothPrefixes;

/** The stack's version. A stack from before version numbers counts as 0. */
export async function readBootstrapVersion(opts: PlatformRecordOptions): Promise<number> {
  const name = bootstrapVersionParameterName(opts.stackPrefix);
  let value: string | undefined;
  try {
    const res = await ssmClient(opts).send(new GetParameterCommand({ Name: name }));
    value = res.Parameter?.Value;
  } catch (err) {
    if ((err as { name?: string }).name === "ParameterNotFound") return 0;
    throw err;
  }
  const version = Number(value);
  if (!value || !Number.isInteger(version)) {
    throw new Error(`The parameter ${name} holds no version number.`);
  }
  return version;
}

/** The refusal of a stack older than the code needs, or null (CLOUD-SETUP-217). */
export function bootstrapVersionRefusal(
  version: number,
  required: number = REQUIRED_BOOTSTRAP_VERSION,
): string | null {
  if (version >= required) return null;
  return (
    `The bootstrap stack is at version ${version}, and this checkout needs version ${required}. ` +
    "Run `starkeep update --platform --bootstrap`."
  );
}
