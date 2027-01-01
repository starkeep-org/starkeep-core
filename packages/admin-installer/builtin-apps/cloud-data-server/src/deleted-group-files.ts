/**
 * The files of deleted groups (STA-625). Nobody can open them any more, so they
 * leave the room of the app, and the usual cleanup of leftovers deletes their bytes.
 *
 * A mistake here deletes the files of a living group, which nothing brings back.
 * {@link removeFilesOfDeletedGroups} is therefore the only code that removes files
 * without a person who asks for these files, and it reads for itself which groups
 * are deleted.
 */
import { CLOUD_TABLES, GROUP_ID_PATTERN } from "@starkeep/protocol-primitives";
import {
  DsqlFileRoom,
  DsqlSharedFiles,
  postgresCompiler,
  withOccRetry,
  type DatabaseClient,
  type StoredFile,
} from "@starkeep/storage-aurora-dsql";

/**
 * One transaction of Aurora DSQL changes at most 3,000 rows (`docs/system-design.md`,
 * "Sync semantics for common data").
 */
const MARKED_AT_ONCE = 1000;
/** The most marked files of one group, so that the request ends in time. */
const MAX_BATCHES = 10;

/** The connections of the two roles. */
export interface TwoRoles {
  /** The app's role, which alone reaches the app's files. */
  readonly client: DatabaseClient;
  /** Starkeep Drive's role, which alone reads the lists of groups. */
  openPlatform(): Promise<DatabaseClient>;
}

/**
 * Mark the files of deleted groups of the app as removed, and answer them. The
 * method looks at every group with files, or at the one group `candidate`.
 *
 * `candidate` only narrows the search. Files go when this method itself reads that
 * the group belongs to this app and is deleted. When the read fails, or its answer
 * misses a group or says something unknown, the method marks nothing at all.
 *
 * The read and the change use two roles, because no role may do both. They need no
 * common transaction, because **the deletion of a group is final**: no code clears
 * `deleted_at_ms` or removes the group's record, except the deletion of all data of
 * the app. `deleted-group-files.source.test.ts` holds this fact. Code that brings a
 * group back would have to change this method first.
 *
 * A failure ends in the log, and the next upload without enough room tries again. A
 * caller that has to finish gives `onFailure`, which may throw.
 */
export async function removeFilesOfDeletedGroups(
  { appId, candidate }: { readonly appId: string; readonly candidate?: string },
  { client, openPlatform }: TwoRoles,
  onFailure: (err: unknown) => void = (err) =>
    console.warn("[shared-files] removing the files of deleted groups failed:", err),
): Promise<StoredFile[]> {
  const marked: StoredFile[] = [];
  try {
    const owners =
      candidate === undefined ? await new DsqlFileRoom(client, appId).owners() : [candidate];
    // The set of all users is no group, so its files never go here.
    const groupIds = owners.filter((id) => GROUP_ID_PATTERN.test(id));
    if (groupIds.length === 0) return marked;

    const query = postgresCompiler
      .selectFrom(CLOUD_TABLES.appGroups)
      .select(["app_id", "id", "deleted_at_ms"])
      .where("app_id", "=", appId)
      .where("id", "in", groupIds)
      .compile();
    const platform = await openPlatform();
    const { rows } = await withOccRetry("groups.deleted", () =>
      platform.query(query.sql, [...query.parameters]),
    );
    const deleted = deletedAmong(groupIds, appId, rows as Record<string, unknown>[]);

    for (const ownerId of deleted) {
      const files = new DsqlSharedFiles(client, appId, ownerId);
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const ids = await files.removeAll(MARKED_AT_ONCE);
        marked.push(...ids.map((id) => ({ ownerId, id })));
        if (ids.length < MARKED_AT_ONCE) break;
      }
    }
  } catch (err) {
    onFailure(err);
  }
  return marked;
}

/** The deleted groups among `groupIds`. Throws unless `rows` says it for each of them. */
function deletedAmong(
  groupIds: readonly string[],
  appId: string,
  rows: readonly Record<string, unknown>[],
): string[] {
  const deletedAt = new Map<unknown, unknown>();
  for (const row of rows) {
    if (row["app_id"] !== appId) throw new Error("the lists answered a group of another app");
    deletedAt.set(row["id"], row["deleted_at_ms"]);
  }
  return groupIds.filter((id) => {
    const at = deletedAt.get(id);
    if (at === null) return false;
    if (at !== undefined && Number(at) > 0) return true;
    throw new Error("the lists do not say of each group whether it is deleted");
  });
}
