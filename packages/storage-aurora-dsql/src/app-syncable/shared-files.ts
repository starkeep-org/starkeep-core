/**
 * The rows about the files that all users of an app (STA-463) or the people of a
 * group (STA-625) keep together, in the app's table {@link SHARED_FILES_TABLE}.
 * A file is in one of three states:
 *
 * - **Started**: an upload link went out. `kept_at` and `removed_at` are empty.
 * - **Kept**: the app confirmed that the bytes are there. `kept_at` is set.
 * - **Removed**: `removed_at` is set, and `kept_at` is empty again.
 *
 * A started file that nobody confirmed and a removed file become leftovers after
 * {@link SHARED_FILE_LEFTOVER_MINUTES}. Every time comes from the database's
 * clock, so no two of them disagree.
 *
 * {@link DsqlSharedFiles} reaches the files of one set or one group. What concerns
 * all files of the app stands in `file-room.ts`.
 */
import { sql } from "kysely";
import { SHARED_FILES_TABLE } from "@starkeep/common-data-api";
import {
  SHARED_FILE_CONFIRM_MINUTES,
  SHARED_FILE_LEFTOVER_MINUTES,
  cloudAppTable,
} from "@starkeep/protocol-primitives";
import { withOccRetry } from "../occ-retry.js";
import { ownerScopedCompiler } from "../query-builder.js";
import type { DatabaseClient } from "../types.js";

/** What the app announced when it started an upload. */
export interface AnnouncedSharedFile {
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** The SHA-256 of the bytes, in lowercase hex. */
  readonly contentHash: string;
}

export type FileRow = Record<string, unknown>;

export const sharedFilesTable = (appId: string) => cloudAppTable(appId, SHARED_FILES_TABLE);

export async function runFileQuery(
  client: DatabaseClient,
  what: string,
  query: { compile(): { readonly sql: string; readonly parameters: readonly unknown[] } },
): Promise<FileRow[]> {
  const compiled = query.compile();
  const { rows } = await withOccRetry(`sharedFiles.${what}`, () =>
    client.query(compiled.sql, [...compiled.parameters]),
  );
  return rows as FileRow[];
}

const minutesAgo = (minutes: number) => sql`now() - ${sql.lit(`${minutes} minutes`)}::interval`;
/** Whether the app may still confirm the file, or has done so. */
const mayBeKept = sql<boolean>`(kept_at is not null or created_at >= ${minutesAgo(SHARED_FILE_CONFIRM_MINUTES)})`;
/** Whether the file is a leftover. A file that {@link mayBeKept} never is. */
export const isLeftover = sql<boolean>`(kept_at is null and coalesce(removed_at, created_at) < ${minutesAgo(SHARED_FILE_LEFTOVER_MINUTES)})`;

export class DsqlSharedFiles {
  private readonly table: string;
  private readonly qb: ReturnType<typeof ownerScopedCompiler>;

  constructor(
    private readonly client: DatabaseClient,
    appId: string,
    setId: string,
  ) {
    this.table = sharedFilesTable(appId);
    this.qb = ownerScopedCompiler(setId);
  }

  private run(what: string, query: Parameters<typeof runFileQuery>[2]): Promise<FileRow[]> {
    return runFileQuery(this.client, what, query);
  }

  async start(id: string, personId: string, file: AnnouncedSharedFile): Promise<void> {
    await this.run(
      "start",
      this.qb.insertInto(this.table).values({
        id,
        mime_type: file.mimeType,
        size_bytes: file.sizeBytes,
        content_hash: file.contentHash,
        created_by: personId,
        created_at: sql`now()`,
      }),
    );
  }

  /** The file, when `personId` started it and may still confirm it, or has confirmed it. */
  async startedBy(
    personId: string,
    id: string,
  ): Promise<(AnnouncedSharedFile & { readonly kept: boolean }) | null> {
    const [row] = await this.run(
      "find",
      this.qb
        .selectFrom(this.table)
        .select(["mime_type", "size_bytes", "content_hash", "kept_at"])
        .where("id", "=", id)
        .where("created_by", "=", personId)
        .where("removed_at", "is", null)
        .where(mayBeKept),
    );
    if (!row) return null;
    return {
      mimeType: String(row["mime_type"]),
      sizeBytes: Number(row["size_bytes"]),
      contentHash: String(row["content_hash"]),
      kept: row["kept_at"] != null,
    };
  }

  /**
   * Confirm the file under the conditions of {@link startedBy}, which hold again
   * here, because a removal may have come in between. False when one fails.
   */
  async keep(personId: string, id: string): Promise<boolean> {
    const rows = await this.run(
      "keep",
      this.qb
        .updateTable(this.table)
        .set({ kept_at: sql`coalesce(kept_at, now())` })
        .where("id", "=", id)
        .where("created_by", "=", personId)
        .where("removed_at", "is", null)
        .where(mayBeKept)
        .returning("id"),
    );
    return rows.length > 0;
  }

  /** The announced type of each confirmed file among `ids`. */
  async keptTypes(ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.run(
      "kept",
      this.qb
        .selectFrom(this.table)
        .select(["id", "mime_type"])
        .where("id", "in", [...ids])
        .where("kept_at", "is not", null)
        .where("removed_at", "is", null),
    );
    return new Map(rows.map((row) => [String(row["id"]), String(row["mime_type"])]));
  }

  /** Mark a file as removed, whoever started it. False when no row has the ID. */
  async remove(id: string): Promise<boolean> {
    const rows = await this.run(
      "remove",
      this.qb
        .updateTable(this.table)
        .set({ kept_at: null, removed_at: sql`coalesce(removed_at, now())` })
        .where("id", "=", id)
        .returning("id"),
    );
    return rows.length > 0;
  }

  /**
   * Mark up to `limit` files as removed, confirmed ones too, and answer their IDs in
   * order.
   * Only for a group that is deleted for good.
   */
  async removeAll(limit: number): Promise<string[]> {
    const found = await this.run(
      "all",
      this.qb
        .selectFrom(this.table)
        .select("id")
        .where("removed_at", "is", null)
        .orderBy("id")
        .limit(limit),
    );
    if (found.length === 0) return [];
    const rows = await this.run(
      "removeAll",
      this.qb
        .updateTable(this.table)
        .set({ kept_at: null, removed_at: sql`coalesce(removed_at, now())` })
        .where(
          "id",
          "in",
          found.map((row) => String(row["id"])),
        )
        .returning("id"),
    );
    return rows.map((row) => String(row["id"])).sort();
  }

  /** Delete the rows of leftovers whose bytes are gone. */
  async forget(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.run(
      "forget",
      this.qb
        .deleteFrom(this.table)
        .where("id", "in", [...ids])
        .where(isLeftover),
    );
  }
}
