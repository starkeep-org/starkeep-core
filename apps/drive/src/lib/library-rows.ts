/**
 * The rows of Drive's library: each file as this computer knows it, beside what
 * the cloud says about it.
 */

import { cloudBaseUrl } from "./cloud-address";
import {
  cloudRecordsByIds,
  DriveNotInstalledError,
  FilesStayHereError,
  ID_BATCH,
  localRecordsByIds,
  type CloudAvailabilityState,
  type CloudRecord,
  type DriveRecord,
} from "./drive-client";
import type { SyncStatus } from "./file-link";
import { syncStatus, type CloudAnswer } from "./sync-status";

export interface LibraryRow extends Partial<DriveRecord> {
  id: string;
  sync_status: SyncStatus;
  /** Whether this computer knows the record. A file only the cloud lists has no link here. */
  known_here: boolean;
  /**
   * Whether the cloud can serve the bytes now, on a row the cloud answered for.
   * "archived" and "restoring" mean the original sits in deep storage, so it
   * cannot be opened or shared as itself until restored.
   */
  cloud_availability: CloudAvailabilityState | null;
  /**
   * Whether the cloud holds a stand-in for this row, so a public link can
   * serve one. False on any type without stand-ins.
   */
  has_stand_in: boolean;
}

/** How the cloud answered while a list was built. */
export interface CloudInfo {
  /** False on a computer without a cloud, whose files have no cloud state to wait for. */
  configured: boolean;
  available: boolean;
  /** True when the account has no common data, so no file has a cloud state either. */
  filesStayHere: boolean;
  error: string | null;
}

/** What `failure`, or null for an answer, says about the cloud. */
export function cloudInfo(failure: Error | null): CloudInfo {
  return {
    configured: failure === null || cloudBaseUrl() !== null,
    available: failure === null,
    filesStayHere: failure instanceof FilesStayHereError,
    error: failure?.message ?? null,
  };
}

export const asError = (err: unknown): Error =>
  err instanceof Error ? err : new Error(String(err));

/**
 * Build the rows of the given records, in the order given.
 *
 * Both sides are asked by ID, so a row never depends on where a page of either
 * list ends. The cloud checks its storage for each file it is asked about this
 * way, which its plain list does not do. A record deleted on this computer, or
 * known to neither side, has no row.
 *
 * `listed` holds records that a cloud list named. Their rows survive a cloud
 * that stops answering in between, with the state "Unknown".
 */
export async function rowsFor(
  ids: readonly string[],
  listed: ReadonlyMap<string, CloudRecord> = new Map(),
): Promise<{ rows: LibraryRow[]; cloud: CloudInfo }> {
  const rows: LibraryRow[] = [];
  let error: Error | null = null;
  for (let start = 0; start < ids.length; start += ID_BATCH) {
    const batch = ids.slice(start, start + ID_BATCH);
    const [local, cloud] = await Promise.all([
      localRecordsByIds(batch),
      // One failure settles the call: asking a cloud that does not answer again
      // for each batch would only keep the member waiting.
      error === null
        ? cloudRecordsByIds(batch).catch((err: unknown) => {
            if (err instanceof DriveNotInstalledError) throw err;
            error = asError(err);
            return null;
          })
        : null,
    ]);
    const localById = new Map(local.map((r) => [r.id, r]));
    const cloudById = new Map((cloud ?? []).map((r) => [r.id, r]));
    const { configured, filesStayHere } = cloudInfo(error);
    const silent: CloudAnswer = { kind: configured && !filesStayHere ? "no-answer" : "no-cloud" };
    for (const id of batch) {
      const here = localById.get(id) ?? null;
      const there = cloudById.get(id) ?? null;
      if (here?.deleted_at) continue;
      const base = here ?? there ?? (cloud === null ? listed.get(id) : undefined);
      if (!base) continue;
      const answer: CloudAnswer = cloud === null ? silent : { kind: "answered", record: there };
      const { availability: _, stand_ins: __, ...facts } = base as DriveRecord & CloudRecord;
      rows.push({
        ...facts,
        sync_status: syncStatus(here, answer),
        known_here: here !== null,
        cloud_availability: there ? (there.availability?.state ?? null) : null,
        has_stand_in: hasStandIn(there),
      });
    }
  }
  return { rows, cloud: cloudInfo(error) };
}

function hasStandIn(record: CloudRecord | null): boolean {
  return (record?.stand_ins?.sizes ?? []).some(
    (s) =>
      (s.role === "canonical" || s.role === "smaller") &&
      s.record_id !== null &&
      s.record_id !== record!.id,
  );
}
