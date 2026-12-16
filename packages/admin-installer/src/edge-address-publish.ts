/**
 * Publish the edge's address map to the live functions, and wait until the
 * distribution serves it (STA-409).
 *
 * The map is the first line of the router and the asset function
 * (`edge-address-map.ts`). Every address write rebuilds it from the
 * registry, which already holds the change, and replaces only that line, so
 * the edge's rules stay at the platform's release. Every call here is a
 * CloudFront control-plane call on functions and distributions, which bills
 * nothing; no call touches a KeyValueStore.
 *
 * install-infra makes the writes under a temp policy: the install or
 * uninstall policy of the app, or `temp-own-address-<holder>` for an address
 * change and the platform's sync (`withEdgeAddressWriter`). Each caller names
 * its own policy, so an address change and an install of another app never
 * detach each other's grant.
 *
 * Two writers at once both land. Each records its change in the registry
 * before it reads the live code, and a write names the ETag of the code it
 * read, so the loser of a race reads the winner's code, rebuilds the map from
 * the registry, which now holds both changes, and writes again.
 */
import {
  CloudFrontClient,
  DescribeFunctionCommand,
  GetDistributionCommand,
  GetFunctionCommand,
  PublishFunctionCommand,
  UpdateFunctionCommand,
} from "@aws-sdk/client-cloudfront";
import { DeleteRolePolicyCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { addressMapLine } from "./builtin-programs/edge-functions";
import {
  AddressMapMissingError,
  FUNCTION_SIZE_LIMIT,
  buildAddressMap,
  nowInSeconds,
  replaceAddressMapLine,
} from "./edge-address-map";
import type { OwnAddressRow } from "./registry";
import { retryingSession } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";
import { buildTempEdgeAddressPolicy } from "./temp-policies";

/** The calls the writer sends; tests pass a fake. */
export interface CloudFrontSender {
  send(command: unknown): Promise<unknown>;
}

/** The two functions that carry the map. MUST match cloud-data-server-program.ts. */
export function addressMapFunctionNames(stackPrefix: string): [string, string] {
  return [`${stackPrefix}-signed-out-redirect`, `${stackPrefix}-app-asset-host`];
}

/** How many writes a conflicting writer may replace before the publish gives up. */
const MAX_ATTEMPTS = 5;

function isStaleEtag(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "PreconditionFailed" || e?.$metadata?.httpStatusCode === 412;
}

/** The domain a function's own-address rules use, from its second line. */
function domainOf(functionName: string, code: string): string {
  const m = /^var DOMAIN = ("[a-z0-9.-]*");$/m.exec(code);
  if (!m) throw new AddressMapMissingError(functionName);
  return JSON.parse(m[1]!) as string;
}

/**
 * Replace the map line of each live function with the map built from
 * `rows()`, and publish it. `rows` reads the registry anew for every attempt.
 * A function that already serves the map gets no write.
 */
export async function publishAddressMap(opts: {
  client: CloudFrontSender;
  stackPrefix: string;
  rows: () => Promise<readonly OwnAddressRow[]>;
  now?: () => number;
}): Promise<void> {
  const now = opts.now ?? nowInSeconds;
  for (const name of addressMapFunctionNames(opts.stackPrefix)) {
    for (let attempt = 1; ; attempt++) {
      const got = (await opts.client.send(
        new GetFunctionCommand({ Name: name, Stage: "DEVELOPMENT" }),
      )) as { ETag?: string; FunctionCode?: Uint8Array };
      const code = new TextDecoder().decode(got.FunctionCode);
      const map = buildAddressMap(await opts.rows(), domainOf(name, code), now());
      const patched = replaceAddressMapLine(name, code, addressMapLine(map));
      // A write that changes nothing skips the update, so the distribution
      // does not deploy again. The live stage may still lag, after a publish
      // that failed, and then gets the development code.
      if (patched === code) {
        const live = (await opts.client.send(
          new GetFunctionCommand({ Name: name, Stage: "LIVE" }),
        )) as { FunctionCode?: Uint8Array };
        if (new TextDecoder().decode(live.FunctionCode) === code) break;
        try {
          await opts.client.send(new PublishFunctionCommand({ Name: name, IfMatch: got.ETag }));
          break;
        } catch (err) {
          if (!isStaleEtag(err) || attempt >= MAX_ATTEMPTS) throw err;
          continue;
        }
      }
      if (Buffer.byteLength(patched) > FUNCTION_SIZE_LIMIT) {
        throw new Error(
          `The cloud's edge has no room for the apps' own addresses: ${name} would pass ` +
            "CloudFront's 10 KB limit. Move an app to the shared address or uninstall one.",
        );
      }
      const described = (await opts.client.send(
        new DescribeFunctionCommand({ Name: name, Stage: "DEVELOPMENT" }),
      )) as {
        FunctionSummary?: {
          FunctionConfig?: { Comment?: string; Runtime?: string };
        };
      };
      const config = described.FunctionSummary?.FunctionConfig;
      try {
        const updated = (await opts.client.send(
          new UpdateFunctionCommand({
            Name: name,
            IfMatch: got.ETag,
            FunctionConfig: {
              Comment: config?.Comment ?? "",
              Runtime: (config?.Runtime ?? "cloudfront-js-2.0") as "cloudfront-js-2.0",
            },
            FunctionCode: new TextEncoder().encode(patched),
          }),
        )) as { ETag?: string };
        await opts.client.send(new PublishFunctionCommand({ Name: name, IfMatch: updated.ETag }));
        break;
      } catch (err) {
        if (!isStaleEtag(err)) throw err;
        if (attempt >= MAX_ATTEMPTS) {
          throw new Error(
            `Other changes to ${name} replaced the address map ${MAX_ATTEMPTS} times in a row. ` +
              "Run the command again.",
            { cause: err },
          );
        }
      }
    }
  }
}

/** How often the wait asks, and for how long, before it gives up. */
export interface DeployWait {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait until the distribution reports `Deployed`: CloudFront serves a
 * published function "as soon as the distributions finish deploying"
 * (requirement 5 of STA-409). Polls every 10 s for at most 20 minutes.
 */
export async function waitUntilDeployed(
  client: CloudFrontSender,
  distributionId: string,
  wait: DeployWait = {},
): Promise<void> {
  const intervalMs = wait.intervalMs ?? 10_000;
  const timeoutMs = wait.timeoutMs ?? 20 * 60_000;
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; ; waited += intervalMs) {
    const got = (await client.send(new GetDistributionCommand({ Id: distributionId }))) as {
      Distribution?: { Status?: string };
    };
    if (got.Distribution?.Status === "Deployed") return;
    if (waited >= timeoutMs) {
      throw new Error(
        `The cloud's edge did not finish deploying within ${Math.round(timeoutMs / 60_000)} minutes. ` +
          "The change reaches members once it does; run the command again to check.",
      );
    }
    await sleep(intervalMs);
  }
}

/**
 * A CloudFront client as install-infra, under a temp policy the caller
 * attached a moment before. Every call retries on a new session while IAM
 * propagates the grant (`retryingSession`). Each hop of the chain gets one
 * attempt: Manager and install-infra exist since bootstrap.
 */
export function installInfraCloudFront(
  roleChainArns: readonly [managerRoleArn: string, installInfraRoleArn: string],
): CloudFrontSender {
  const run = retryingSession(async () => {
    const credentials: AwsCredentials = await roleChain([...roleChainArns], { assumeAttempts: 1 });
    // CloudFront is global; its API answers in us-east-1.
    return new CloudFrontClient({ region: "us-east-1", credentials });
  });
  return {
    send: (command) =>
      run(`cloudfront ${(command as object).constructor.name}`, (client) =>
        client.send(command as never),
      ),
  };
}

export interface EdgeAddressAccess {
  stackPrefix: string;
  accountId: string;
  distributionId: string;
  managerRoleArn: string;
  installInfraRoleArn: string;
  /** Names the temp policy: an app id, or `platform`. */
  holder: string;
}

/** The temp policy's name on install-infra. */
export function ownAddressPolicyName(holder: string): string {
  return `temp-own-address-${holder}`;
}

/**
 * Run `fn` with a CloudFront client as install-infra, under the temp policy
 * `temp-own-address-<holder>`, which grants the writes on the deployment's
 * two functions and the read of its distribution. Detaches the policy after.
 */
export async function withEdgeAddressWriter<T>(
  access: EdgeAddressAccess,
  fn: (client: CloudFrontSender) => Promise<T>,
): Promise<T> {
  const managerCreds = await roleChain([access.managerRoleArn]);
  const iam = new IAMClient({ credentials: managerCreds });
  const RoleName = `${access.stackPrefix}-install-infra-role`;
  const PolicyName = ownAddressPolicyName(access.holder);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName,
      PolicyName,
      PolicyDocument: buildTempEdgeAddressPolicy(
        access.stackPrefix,
        access.accountId,
        access.distributionId,
      ),
    }),
  );
  try {
    return await fn(installInfraCloudFront([access.managerRoleArn, access.installInfraRoleArn]));
  } finally {
    try {
      await iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName }));
    } catch (err) {
      if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
    }
  }
}
