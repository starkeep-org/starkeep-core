/**
 * The cloud's answers about an account and its apps (STA-351). A cloud operator
 * decides whether an account holds common data and which apps it may use, and
 * every cloud path that serves an app's request checks both. The broker, the
 * app client and the devices read the codes from here.
 */

/** The code of the 403 for an app that the member's account may not use. */
export const APP_NOT_ALLOWED = "APP_NOT_ALLOWED";

/**
 * The code of the 503 while the cloud cannot read the account's apps. The
 * answer says nothing about the account, so a caller tries again.
 */
export const ACCOUNT_APPS_UNAVAILABLE = "ACCOUNT_APPS_UNAVAILABLE";

/**
 * The code of the 403 for a request for common data by an account that holds
 * none. An app that the account may use still reaches its own data.
 */
export const NO_COMMON_DATA = "NO_COMMON_DATA";

/** What a member reads with {@link NO_COMMON_DATA}. */
export const NO_COMMON_DATA_MESSAGE = "This account has no common data on this cloud";

/**
 * Whether a computer's library syncs. `/sync/status` answers it to apps, and
 * `/auth/status` to admin-web and the CLI. An older computer names no such field.
 */
export type LibrarySync =
  | { readonly syncs: true }
  | { readonly syncs: false; readonly reason: "no-common-data" };

/** What a person reads while the library of the computer does not sync for {@link LibrarySync}'s reason. */
export const FILES_STAY_HERE_MESSAGE =
  "This account has no common data. Files on this computer stay here.";

/** What a member reads for an app that the account may not use. */
export function appNotAllowedMessage(appName: string): string {
  return `This account cannot use ${appName} on this cloud.`;
}

export const ACCOUNT_APPS_UNAVAILABLE_MESSAGE =
  "The cloud could not check this account's apps. Try again.";

/**
 * The route that tells a signed-in computer what its account may use, relative to
 * `/apps/starkeep-drive`. It answers {@link DeviceAccount} to computers alone.
 */
export const DEVICE_ACCOUNT_ROUTE = "/account";

/**
 * What an account may use. The answer guides a computer and grants nothing: the
 * cloud decides again about each request.
 */
export interface DeviceAccount {
  /** Whether the account holds common data, by the token of the request. */
  readonly commonData: boolean;
  /**
   * The chosen apps that the cloud holds, without Starkeep Drive. "all" is the
   * stored choice, and stands for no app while the account holds no common data.
   */
  readonly apps: "all" | readonly string[];
}
