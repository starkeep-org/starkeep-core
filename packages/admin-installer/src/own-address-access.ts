/**
 * The own-address store under install-infra. `withOwnAddressStore` serves a
 * write that deploys nothing: an address change (`set-cloud-app-address`) or
 * the platform's sync at the end of a cloud data server install (STA-95).
 * `installInfraOwnAddressStore` serves an app install or uninstall, which
 * attaches its own temp policy (STA-297).
 *
 * install-infra holds no standing power. The caller attaches a temp policy
 * that grants the store's data plane on the deployment's one store, writes,
 * and detaches it. Each caller names its own policy, so an address change and
 * an install of another app never detach each other's grant.
 */
import { DeleteRolePolicyCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { keyValueStore, type OwnAddressStore } from "./own-address-sync";
import { isAccessDeniedError, retryOnAccessDenied } from "./retry-on-access-denied";
import { roleChain } from "./session";
import { buildTempOwnAddressPolicy } from "./temp-policies";

export interface OwnAddressAccess {
  stackPrefix: string;
  managerRoleArn: string;
  installInfraRoleArn: string;
  storeArn: string;
  /** Names the temp policy: an app id, or `platform`. */
  holder: string;
}

/** The temp policy's name on install-infra. */
export function ownAddressPolicyName(holder: string): string {
  return `temp-own-address-${holder}`;
}

/**
 * A store whose calls retry while the fresh grant propagates. A call that
 * meets AccessDenied drops its session, and the retry assumes a new one. A
 * probe on a live stack (2026-12-04) found that a session which met a denial
 * right after the grant went on meeting stale denials for its later calls,
 * while every session assumed later succeeded. A platform sync that retried
 * one session got AccessDenied for its whole 209-second budget. An open that
 * failed, on a dropped connection for example, is dropped too, because its
 * promise would hand every retry the same failure.
 */
function retrying(open: () => Promise<OwnAddressStore>): OwnAddressStore {
  let current: Promise<OwnAddressStore> | undefined;
  const call =
    <T>(label: string, use: (store: OwnAddressStore) => Promise<T>) =>
    () =>
      retryOnAccessDenied(label, async () => {
        const session = (current ??= open());
        let store: OwnAddressStore;
        try {
          store = await session;
        } catch (err) {
          if (current === session) current = undefined;
          throw err;
        }
        try {
          return await use(store);
        } catch (err) {
          if (isAccessDeniedError(err) && current === session) current = undefined;
          throw err;
        }
      });
  return {
    get: (key) => call(`own-address get ${key}`, (s) => s.get(key))(),
    put: (key, value) => call(`own-address put ${key}`, (s) => s.put(key, value))(),
    delete: (key) => call(`own-address delete ${key}`, (s) => s.delete(key))(),
    update: (key, decide) => call(`own-address update ${key}`, (s) => s.update(key, decide))(),
  };
}

/**
 * The store as install-infra, under a temp policy the caller attached a moment
 * before. Every call retries on a new session while IAM propagates the grant.
 * Each hop of the chain gets one attempt: Manager and install-infra exist
 * since bootstrap, so a denied assume is a real defect, and the store's retry
 * already bounds the wait before it shows.
 */
export function installInfraOwnAddressStore(
  storeArn: string,
  roleChainArns: readonly [managerRoleArn: string, installInfraRoleArn: string],
): OwnAddressStore {
  return retrying(async () =>
    keyValueStore(storeArn, await roleChain([...roleChainArns], { assumeAttempts: 1 })),
  );
}

export async function withOwnAddressStore<T>(
  access: OwnAddressAccess,
  fn: (store: OwnAddressStore) => Promise<T>,
): Promise<T> {
  const managerCreds = await roleChain([access.managerRoleArn]);
  const iam = new IAMClient({ credentials: managerCreds });
  const RoleName = `${access.stackPrefix}-install-infra-role`;
  const PolicyName = ownAddressPolicyName(access.holder);
  await iam.send(
    new PutRolePolicyCommand({
      RoleName,
      PolicyName,
      PolicyDocument: buildTempOwnAddressPolicy(access.storeArn),
    }),
  );
  try {
    return await fn(
      installInfraOwnAddressStore(access.storeArn, [
        access.managerRoleArn,
        access.installInfraRoleArn,
      ]),
    );
  } finally {
    try {
      await iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName }));
    } catch (err) {
      if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
    }
  }
}
