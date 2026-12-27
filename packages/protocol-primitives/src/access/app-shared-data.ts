/**
 * The ID of the one set of users that app shared data knows: every user of the
 * app. It stands where a personal row or key holds the person's ID. A person's
 * ID is a UUID, so the two never meet.
 */
export const EVERYONE_SET_ID = "set-everyone";

/** The column of a shared table in which the platform keeps the ID of the person who added the entry. */
export const AUTHOR_COLUMN = "created_by";

/**
 * The code of the 403 for a change of another person's entry in a shared table
 * whose rule is "author".
 */
export const NOT_AUTHOR = "not-author";

/**
 * How many bytes the values of one shared entry may hold. A read loads up to
 * 500 entries at once, so without a limit one user of the app could store a few
 * large entries and make the list fail for all the others. One letter beyond
 * Latin-1 doubles the memory of its whole text, so 500 entries at the limit can
 * take 16 MB.
 */
export const SHARED_ENTRY_MAX_BYTES = 16 * 1024;

/** The code of the 400 for a write that makes an entry larger than {@link SHARED_ENTRY_MAX_BYTES}. */
export const ENTRY_TOO_LARGE = "entry-too-large";

/** The size of an entry's values, with text in UTF-8. */
export function sharedEntryBytes(values: readonly unknown[]): number {
  const encoder = new TextEncoder();
  return values.reduce<number>((sum, value) => {
    if (value === null || value === undefined) return sum;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return sum + encoder.encode(text).length;
  }, 0);
}

// The limits of shared files, the files that all users of an app keep together.
// Each one stands here alone.

/** How many seconds a link stores or opens a shared file. */
export const SHARED_FILE_LINK_SECONDS = 5 * 60;

/** How many bytes one shared file may hold. */
export const SHARED_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** How many bytes the shared files of one app may hold together, unconfirmed ones included. */
export const SHARED_FILES_MAX_BYTES = 1024 * 1024 * 1024;

/** How many minutes after the start of an upload the app may confirm the file. */
export const SHARED_FILE_CONFIRM_MINUTES = 60;

/**
 * After how many minutes an unconfirmed upload, or what is left of a removed
 * file, may go. It is longer than {@link SHARED_FILE_CONFIRM_MINUTES}, so no
 * cleanup meets a file that the app may still confirm.
 */
export const SHARED_FILE_LEFTOVER_MINUTES = 120;

/** The code of the 403 for a request about shared files that lacks the mark of the app's server. */
export const APP_SERVER_ONLY = "app-server-only";

/** The code of the 400 for a file larger than {@link SHARED_FILE_MAX_BYTES}. */
export const FILE_TOO_LARGE = "file-too-large";

/** The code of the 409 for an upload that would pass {@link SHARED_FILES_MAX_BYTES}. */
export const FILES_FULL = "files-full";

/** The code of the 404 for an ID that no file has, or none that the person may confirm. */
export const NO_SUCH_FILE = "no-such-file";

/** The code of the 409 for confirming a file whose announced bytes are not there. */
export const FILE_NOT_ARRIVED = "not-arrived";
