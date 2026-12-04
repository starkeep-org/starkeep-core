/**
 * The own-address store under install-infra, for a write that deploys
 * nothing: an address change (`set-cloud-app-address`) or the platform's sync
 * at the end of a cloud data server install (STA-95).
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
 * one session got AccessDenied for its whole 209-second budget.
 */
function retrying(open: () => Promise<OwnAddressStore>): OwnAddressStore {
  let current: Promise<OwnAddressStore> | undefined;
  const call =
    <T>(label: string, use: (store: OwnAddressStore) => Promise<T>) =>
    () =>
      retryOnAccessDenied(label, async () => {
        const session = (current ??= open());
        try {
          return await use(await session);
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
    const open = async () =>
      keyValueStore(
        access.storeArn,
        await roleChain([access.managerRoleArn, access.installInfraRoleArn]),
      );
    return await fn(retrying(open));
  } finally {
    try {
      await iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName }));
    } catch (err) {
      if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
    }
  }
}
