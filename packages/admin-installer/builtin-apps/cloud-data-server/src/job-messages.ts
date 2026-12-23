/**
 * The words a stopped job shows on the connections page and in the app's
 * job list, so the dispatcher and the data server say the same thing.
 */

export const SIGNED_OUT_MESSAGE =
  "You signed out everywhere, or your account was disabled. Turn the job on again to resume it.";

/** For the stored row of a job that an older cloud stopped. This cloud stops no job with it. */
export const NO_LIBRARY_MESSAGE =
  "Your account has no common data on this cloud, so the job cannot reach your data.";

/** The cloud operator's choice for the account leaves this app out. */
export function noAppAccessMessage(appName: string): string {
  return `Your account cannot use ${appName} on this cloud, so the job cannot run.`;
}

export const NEEDS_CONSENT_MESSAGE =
  "The app changed this job since you turned it on. Turn it on again to approve the change.";
