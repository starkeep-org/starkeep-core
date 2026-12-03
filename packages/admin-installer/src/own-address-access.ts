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
import { retryOnAccessDenied } from "./retry-on-access-denied";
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

/** A store whose calls retry while the fresh grant propagates. */
function retrying(store: OwnAddressStore): OwnAddressStore {
  return {
    get: (key) => retryOnAccessDenied(`own-address get ${key}`, () => store.get(key)),
    put: (key, value) => retryOnAccessDenied(`own-address put ${key}`, () => store.put(key, value)),
    delete: (key) => retryOnAccessDenied(`own-address delete ${key}`, () => store.delete(key)),
    update: (key, decide) =>
      retryOnAccessDenied(`own-address update ${key}`, () => store.update(key, decide)),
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
    const infraCreds = await roleChain([access.managerRoleArn, access.installInfraRoleArn]);
    return await fn(retrying(keyValueStore(access.storeArn, infraCreds)));
  } finally {
    try {
      await iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName }));
    } catch (err) {
      if ((err as { name?: string }).name !== "NoSuchEntityException") throw err;
    }
  }
}
