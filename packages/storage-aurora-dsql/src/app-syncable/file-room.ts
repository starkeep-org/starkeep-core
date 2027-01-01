/**
 * The room that the files of one app take, whichever set or group holds them
 * (STA-625). One limit counts over all of them, and one cleanup serves them all,
 * because no request may ever come again for a single group.
 *
 * In the cloud data server, only these statements read the files of several owners at once.
 * They answer sizes, IDs and owners, and never what a file is or who stored it.
 * A change of a row always goes through the {@link DsqlSharedFiles} of its owner.
 */
import { sql } from "kysely";
import { OWNER_COLUMN } from "@starkeep/protocol-primitives";
import { compiler } from "../query-builder.js";
import type { DatabaseClient } from "../types.js";
import { DsqlSharedFiles, isLeftover, runFileQuery, sharedFilesTable } from "./shared-files.js";

/** One stored file: an ID counts only inside its set or group. */
export interface StoredFile {
  /** The ID of the set of all users, or of the group. */
  readonly ownerId: string;
  readonly id: string;
}

export class DsqlFileRoom {
  constructor(
    private readonly client: DatabaseClient,
    private readonly appId: string,
  ) {}

  /**
   * How many bytes the files may hold. A started file counts, because its bytes
   * may be there. A removed file does not.
   */
  async totalBytes(): Promise<number> {
    const rows = await runFileQuery(
      this.client,
      "total",
      compiler
        .selectFrom(sharedFilesTable(this.appId))
        .select([OWNER_COLUMN, sql<string>`sum(size_bytes)`.as("bytes")])
        .where("removed_at", "is", null)
        .groupBy(OWNER_COLUMN),
    );
    return rows.reduce((sum, row) => sum + Number(row["bytes"]), 0);
  }

  /** The sets and groups with files that take room. */
  async owners(): Promise<string[]> {
    const rows = await runFileQuery(
      this.client,
      "owners",
      compiler
        .selectFrom(sharedFilesTable(this.appId))
        .select(OWNER_COLUMN)
        .distinct()
        .where("removed_at", "is", null),
    );
    return rows.map((row) => String(row[OWNER_COLUMN]));
  }

  /** Up to `limit` leftovers. */
  async leftovers(limit: number): Promise<StoredFile[]> {
    const rows = await runFileQuery(
      this.client,
      "leftovers",
      compiler
        .selectFrom(sharedFilesTable(this.appId))
        .select([OWNER_COLUMN, "id"])
        .where(isLeftover)
        .limit(limit),
    );
    return rows.map((row) => ({ ownerId: String(row[OWNER_COLUMN]), id: String(row["id"]) }));
  }

  /** Delete the rows of leftovers whose bytes are gone. */
  async forget(files: readonly StoredFile[]): Promise<void> {
    for (const ownerId of new Set(files.map((file) => file.ownerId))) {
      const ids = files.filter((file) => file.ownerId === ownerId).map(({ id }) => id);
      await new DsqlSharedFiles(this.client, this.appId, ownerId).forget(ids);
    }
  }
}
