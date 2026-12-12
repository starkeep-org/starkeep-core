/**
 * The cloud's two answers about an account's apps (STA-351). A cloud operator
 * can limit which apps an account may use, and every cloud path that serves an
 * app's request checks the limit. The broker, the app client and the devices
 * read the codes from here.
 */

/** The code of the 403 for an app that the member's account may not use. */
export const APP_NOT_ALLOWED = "APP_NOT_ALLOWED";

/**
 * The code of the 503 while the cloud cannot read the account's apps. The
 * answer says nothing about the account, so a caller tries again.
 */
export const ACCOUNT_APPS_UNAVAILABLE = "ACCOUNT_APPS_UNAVAILABLE";

/** What a member reads for an app that the account may not use. */
export function appNotAllowedMessage(appName: string): string {
  return `This account cannot use ${appName} on this cloud.`;
}

export const ACCOUNT_APPS_UNAVAILABLE_MESSAGE =
  "The cloud could not check this account's apps. Try again.";
