/**
 * The answer to rows that lost: for each pushed row that this side did not
 * take, its own newer version. A caller that skipped an edit offers its older
 * version in every sync, and no scan returns the edit, because the caller's
 * position lies above it.
 */
import {
  compareHLC,
  type DataRecord,
  type HLCTimestamp,
  type RecordLabel,
} from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "@starkeep/storage-adapter";
import type {
  AppSyncableRowEntry,
  ScanCapableApplier,
  SyncRecordItem,
  Watermarks,
} from "../types.js";

/**
 * The bytes that the rows of an answer may take before no winning version is
 * added. The cloud's function answers with at most 6 MB, and the rest of the
 * answer needs a place as well.
 */
export const MAX_ANSWER_BYTES = 4_000_000;

/** What this side did not take of a push. */
export interface LostRows {
  /** This side's own version of each record that lost, and never an equal one. */
  readonly records: readonly DataRecord[];
  /** The pushed labels that this side did not store. An equal one is among them. */
  readonly labels: readonly RecordLabel[];
  /** The pushed app rows that this side did not store. An equal one is among them. */
  readonly appRows: readonly AppSyncableRowEntry[];
}

/** The rows of an answer. */
export interface AnswerRows {
  readonly records: SyncRecordItem[];
  readonly labels: RecordLabel[];
  readonly appSyncableRows: AppSyncableRowEntry[];
}

const labelKey = (l: RecordLabel) => JSON.stringify([l.recordId, l.appId, l.key, l.value]);

/** The labels of `pushed` without those in `stored`, each key with its newest time. */
export function labelsNotStored(
  pushed: readonly RecordLabel[],
  stored: readonly RecordLabel[],
): RecordLabel[] {
  const taken = new Set(stored.map(labelKey));
  const lost = new Map<string, RecordLabel>();
  for (const label of pushed) {
    const key = labelKey(label);
    const other = lost.get(key);
    if (taken.has(key) || (other && compareHLC(other.updatedAt, label.updatedAt) > 0)) continue;
    lost.set(key, label);
  }
  return [...lost.values()];
}

/**
 * Whether the caller claims to hold a version, by the `positions` that it
 * named. The scan returns every version above a position, page by page. One of
 * them ahead of its page would raise the caller's position over the rows between.
 */
export function claimedBy(positions: Watermarks): (at: HLCTimestamp) => boolean {
  return (at) => {
    const position = positions[at.nodeId];
    return position !== undefined && compareHLC(at, position) <= 0;
  };
}

/**
 * Adds the versions that won over `lost` to `page`, as far as the answer has
 * room. Answers whether a version found no place. The version comes when the
 * caller pushes its row again, which it does while no newer row of the same
 * writer has landed here.
 *
 * Every version comes from the scoped reads of the scan, so the caller gets
 * nothing here that an empty request would not return. A read that fails leaves
 * the versions out: the page itself has to arrive.
 */
export async function addWinningVersions(
  page: AnswerRows,
  lost: LostRows,
  claimed: (at: HLCTimestamp) => boolean,
  from: {
    readonly databaseAdapter: DatabaseAdapter;
    readonly applier: Pick<ScanCapableApplier, "readRows"> | undefined;
    readonly withMetadata: (records: readonly DataRecord[]) => Promise<SyncRecordItem[]>;
  },
): Promise<boolean> {
  let leftOut = false;
  let room: number | undefined;
  // Measured on the text as the function sends it: JSON as a string inside JSON.
  const bytesOf = (rows: unknown) =>
    new TextEncoder().encode(JSON.stringify(JSON.stringify(rows))).length;
  const fits = (row: unknown): boolean => {
    room ??= MAX_ANSWER_BYTES - bytesOf([page.records, page.labels, page.appSyncableRows]);
    const bytes = bytesOf(row);
    if (bytes > room) {
      // A version above the whole limit never fits. Only the check brings it.
      leftOut ||= bytes <= MAX_ANSWER_BYTES;
      return false;
    }
    room -= bytes;
    return true;
  };
  try {
    const records = lost.records.filter((r) => claimed(r.updatedAt));
    if (records.length > 0) {
      page.records.push(...(await from.withMetadata(records)).filter(fits));
    }

    if (lost.labels.length > 0) {
      const pushed = new Map(lost.labels.map((l) => [labelKey(l), l.updatedAt]));
      for (const label of await from.databaseAdapter.getLabels(lost.labels)) {
        const beaten = compareHLC(label.updatedAt, pushed.get(labelKey(label))!) > 0;
        if (beaten && claimed(label.updatedAt) && fits(label)) page.labels.push(label);
      }
    }

    if (lost.appRows.length > 0 && from.applier?.readRows) {
      const wanted = (pushed: AppSyncableRowEntry, at: HLCTimestamp) =>
        compareHLC(at, pushed.timestamp) > 0 && claimed(at);
      for await (const entry of from.applier.readRows(lost.appRows, wanted)) {
        if (fits(entry)) page.appSyncableRows.push(entry);
        // The rows after this one can be as large, and each costs memory.
        else if (leftOut) break;
      }
    }
  } catch (err) {
    console.warn(
      `[sync] could not read the versions that won over a push: ${(err as Error).message}`,
    );
  }
  return leftOut;
}
