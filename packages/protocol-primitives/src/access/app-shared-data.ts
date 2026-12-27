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
