/**
 * The scheme of `starkeep update`'s options.
 *
 * After `starkeep update --platform --to <commit>` moves the checkout, the
 * update continues on that commit's own CLI. A CLI that reads the options
 * under an older scheme would do something else with them: before scheme 2,
 * a plain `update --platform` also applied the bootstrap stack. So the update
 * reads this file at the named commit and refuses a commit whose scheme is
 * older, or that lacks the file.
 *
 * Raise the number when a change makes an older CLI misread the options that
 * the continued process receives.
 */
import { fileAt } from "./git";

export const UPDATE_SCHEME = 2;

/** Where this file sits in the platform checkout. */
export const UPDATE_SCHEME_PATH = "packages/cli/src/update-scheme.ts";

/** Whether the CLI at `commit` reads the options under this scheme or a newer one. */
export function readsThisScheme(root: string, commit: string): boolean {
  const text = fileAt(root, commit, UPDATE_SCHEME_PATH);
  const match = text?.match(/export const UPDATE_SCHEME = (\d+);/);
  return match !== null && match !== undefined && Number(match[1]) >= UPDATE_SCHEME;
}
