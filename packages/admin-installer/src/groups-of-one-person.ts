/**
 * The groups of all apps that only one person could open (STA-625). When the account
 * of this person goes, nobody can ever open or delete them, and their files would take
 * the room of the app for good. `scripts/clear-user-cloud-data.ts` therefore deletes
 * these groups as their owner would: the record gets the time, and the entries stay in
 * the database, no longer reachable. The script then deletes the files.
 *
 * A group with anybody else on its list never counts, whatever the right of that
 * person. The change repeats the condition, so a list that grew since the count keeps
 * its group.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";

const GROUPS = CLOUD_TABLES.appGroups;
/** `$1` is the person. */
const OF_ONE_PERSON = `owner_user_id = $1 AND deleted_at_ms IS NULL AND NOT EXISTS (
  SELECT 1 FROM ${CLOUD_TABLES.appGroupMembers} AS other
   WHERE other.app_id = ${GROUPS}.app_id AND other.group_id = ${GROUPS}.id AND other.user_id <> $1)`;

/** Answers the number as `n`. */
export const COUNT_GROUPS_OF_ONE_PERSON = `SELECT count(*)::int AS n FROM ${GROUPS} WHERE ${OF_ONE_PERSON}`;
/** `$2` is the time in milliseconds. */
export const DELETE_GROUPS_OF_ONE_PERSON = `UPDATE ${GROUPS} SET deleted_at_ms = $2 WHERE ${OF_ONE_PERSON}`;

/**
 * The groups of the person whose record says "deleted", and only these may lose their
 * files. The person may have deleted some of them long ago, and a part of their files
 * can still wait for the cleanup.
 */
export const DELETED_GROUPS_OF_PERSON = `SELECT app_id, id FROM ${GROUPS} WHERE owner_user_id = $1 AND deleted_at_ms IS NOT NULL`;
/** These groups, and the ones that {@link DELETE_GROUPS_OF_ONE_PERSON} would add. For a preview. */
export const GROUPS_TO_EMPTY = `${DELETED_GROUPS_OF_PERSON} UNION ALL SELECT app_id, id FROM ${GROUPS} WHERE ${OF_ONE_PERSON}`;
