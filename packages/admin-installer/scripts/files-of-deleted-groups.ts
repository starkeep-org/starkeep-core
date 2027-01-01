/**
 * The files of the groups that a person owned and that are deleted, for
 * `clear-user-cloud-data.ts` (STA-625). The bucket lets nobody but the app delete them,
 * so this only marks their rows as removed. The app's own cleanup then deletes the
 * bytes with later uploads and removals.
 *
 * {@link removeFilesOfDeletedGroups} marks the rows, as after a deletion in the app. It
 * reads for itself that a group is deleted, so a wrong list here removes nothing. Its
 * two roles are one here: the database's administrator reads the lists and reaches the
 * files of every app.
 */
import { SHARED_FILES_TABLE } from "@starkeep/common-data-api";
import { APP_DATA_SCHEMA, cloudAppTableName } from "@starkeep/protocol-primitives";
import { removeFilesOfDeletedGroups } from "../builtin-apps/cloud-data-server/src/deleted-group-files.js";
import { DELETED_GROUPS_OF_PERSON, GROUPS_TO_EMPTY } from "../src/groups-of-one-person.js";

export interface Database {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * The groups that `statement` names, in the apps that have a table of files. A cloud
 * from before the groups has none. Any other table that is missing stays an error,
 * because the files of the next groups would otherwise stay without a word.
 */
async function groupsWithTable(database: Database, statement: string, personId: string) {
  const { rows: tables } = await database.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = '${APP_DATA_SCHEMA}'`,
  );
  const known = new Set(tables.map((row) => String(row["table_name"])));
  const { rows } = await database.query(statement, [personId]).catch((err: unknown) => {
    if ((err as { code?: unknown }).code === "42P01") return { rows: [] };
    throw err;
  });
  return rows
    .map((row) => {
      const appId = String(row["app_id"]);
      return { appId, id: String(row["id"]), table: cloudAppTableName(appId, SHARED_FILES_TABLE) };
    })
    .filter(({ table }) => known.has(table));
}

/** How many files {@link removeFilesOfPersonsGroups} would mark. Changes nothing. */
export async function countFilesOfPersonsGroups(
  database: Database,
  personId: string,
): Promise<number> {
  let files = 0;
  for (const { id, table } of await groupsWithTable(database, GROUPS_TO_EMPTY, personId)) {
    const { rows } = await database.query(
      `SELECT count(*)::int AS n FROM "${APP_DATA_SCHEMA}"."${table}" WHERE user_id = $1 AND removed_at IS NULL`,
      [id],
    );
    files += Number(rows[0]?.["n"]);
  }
  return files;
}

/**
 * Mark the files of every deleted group of the person as removed, and answer how many.
 * A failure throws. A second call finishes what a first one left.
 */
export async function removeFilesOfPersonsGroups(
  database: Database,
  personId: string,
): Promise<number> {
  const client = { query: database.query.bind(database), end: async () => {} };
  const roles = { client, openPlatform: async () => client };
  let files = 0;
  for (const { appId, id } of await groupsWithTable(database, DELETED_GROUPS_OF_PERSON, personId)) {
    // One call marks a limited number of files, each part in a transaction of its own.
    for (let marked = 1; marked > 0; files += marked) {
      const removed = await removeFilesOfDeletedGroups({ appId, candidate: id }, roles, (err) => {
        throw err;
      });
      marked = removed.length;
    }
  }
  return files;
}
