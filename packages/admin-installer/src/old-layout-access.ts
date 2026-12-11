/**
 * How an operation reaches the files bucket across members, for the move to
 * the common data layout (STA-295, plan C5): as the cloud data server's role,
 * whose boundary alone allows it, under a temporary policy that Manager
 * attaches for one operation and detaches on every path.
 */
import { S3Client } from "@aws-sdk/client-s3";
import { attachTempMoveObjectsPolicy, detachTempMoveObjectsPolicy } from "./iam";
import type { FilesBucket } from "./old-layout-objects";
import { retryingSession } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";
import { MOVE_OBJECTS_SESSION, type MoveObjectsWork } from "./temp-policies";

export interface OldLayoutAccessInput {
  stackPrefix: string;
  region: string;
  accountId: string;
  filesBucket: string;
  work: MoveObjectsWork;
  /** Manager's credentials, opened again before they expire (`renewing`). */
  manager: () => Promise<AwsCredentials>;
}

/** Run `body` with the files bucket open for one operation. */
export async function withOldLayoutAccess<T>(
  input: OldLayoutAccessInput,
  body: (files: FilesBucket) => Promise<T>,
): Promise<T> {
  const { stackPrefix, region, filesBucket } = input;
  const roleArn = `arn:aws:iam::${input.accountId}:role/${stackPrefix}-app-cloud-data-server-role`;
  // S3 learns of the attached policy within seconds to minutes, and a session
  // that met a denial can go on meeting it (STA-297), so each refusal opens a
  // new session. The client asks for credentials again with five minutes left.
  const call = retryingSession(
    async () =>
      new S3Client({
        region,
        maxAttempts: 10,
        credentials: () =>
          input.manager().then((baseCredentials) =>
            roleChain([roleArn], {
              baseCredentials,
              region,
              sessionPrefix: MOVE_OBJECTS_SESSION,
              assumeAttempts: 1,
            }),
          ),
      }),
  );
  let result: T;
  try {
    // Inside the try: an attach that threw may still have reached IAM.
    await attachTempMoveObjectsPolicy(stackPrefix, filesBucket, input.work, await input.manager());
    result = await body({ bucket: filesBucket, call });
  } catch (err) {
    await detachAfterFailure(input);
    throw err;
  }
  await detachTempMoveObjectsPolicy(stackPrefix, await input.manager());
  return result;
}

/** The failure stays the error the operator sees, so a failed detach is a warning. */
async function detachAfterFailure({ stackPrefix, manager }: OldLayoutAccessInput): Promise<void> {
  try {
    await detachTempMoveObjectsPolicy(stackPrefix, await manager());
  } catch (err) {
    console.warn(
      `Could not detach temp-move-objects-cloud-data-server on ${stackPrefix}-app-cloud-data-server-role: ` +
        `${err instanceof Error ? err.message : String(err)} ` +
        "The next move, cleanup or install of the cloud data server removes it.",
    );
  }
}
