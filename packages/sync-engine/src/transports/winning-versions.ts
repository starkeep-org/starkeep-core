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
  /** This side's own version of each record that lost, with the time of the pushed one. */
  readonly records: readonly { readonly won: DataRecord; readonly pushed: HLCTimestamp }[];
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

/** The labels of `pushed` without those in `stored`. */
export function labelsNotStored(
  pushed: readonly RecordLabel[],
  stored: readonly RecordLabel[],
): RecordLabel[] {
  const taken = new Set(stored.map(labelKey));
  return pushed.filter((label) => !taken.has(labelKey(label)));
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
 * The bytes of `rows` in the function's reply, which holds the answer's JSON as
 * a string inside JSON. The second JSON would only escape quotation marks and
 * backslashes, and a copy of a large row costs memory, so this counts instead.
 */
export function bytesInReply(rows: unknown): number {
  const json = JSON.stringify(rows);
  let bytes = json.length + 2;
  for (let i = 0; i < json.length; i += 1) {
    const unit = json.charCodeAt(i);
    if (unit === 0x22 || unit === 0x5c) bytes += 1;
    else if (unit >= 0x80) {
      // One of the two units of a character beyond the BMP takes two bytes.
      const half = unit >= 0xd800 && unit <= 0xdfff;
      bytes += unit < 0x800 || half ? 1 : 2;
    }
  }
  return bytes;
}

/**
 * Adds the versions that won over `lost` to `page`, as far as the answer has
 * room. Answers, per writer of the pushed rows, the time of the first one whose
 * version found no place. The version comes when the caller pushes that row
 * again.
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
): Promise<Watermarks> {
  const leftOut: Watermarks = {};
  let left: number | undefined;
  const room = () =>
    (left ??= MAX_ANSWER_BYTES - bytesInReply([page.records, page.labels, page.appSyncableRows]));
  const fits = (row: unknown, pushed: HLCTimestamp): boolean => {
    const bytes = bytesInReply(row);
    if (bytes > room()) {
      // A version above the whole limit never fits. Only the check brings it.
      if (bytes <= MAX_ANSWER_BYTES) leaveOut(pushed);
      return false;
    }
    left = room() - bytes;
    return true;
  };
  const leaveOut = (pushed: HLCTimestamp) => {
    const first = leftOut[pushed.nodeId];
    if (!first || compareHLC(pushed, first) < 0) leftOut[pushed.nodeId] = pushed;
  };
  try {
    const records = lost.records.filter(({ won }) => claimed(won.updatedAt));
    const items = await from.withMetadata(records.map(({ won }) => won));
    page.records.push(...items.filter((item, i) => fits(item, records[i]!.pushed)));

    if (lost.labels.length > 0) {
      const pushed = new Map(lost.labels.map((l) => [labelKey(l), l.updatedAt]));
      for (const label of await from.databaseAdapter.getLabels(lost.labels)) {
        const at = pushed.get(labelKey(label))!;
        const beaten = compareHLC(label.updatedAt, at) > 0;
        if (beaten && claimed(label.updatedAt) && fits(label, at)) page.labels.push(label);
      }
    }

    if (lost.appRows.length > 0 && from.applier?.readRows) {
      // The pushed rows whose version did not come yet.
      const waiting = new Set<AppSyncableRowEntry>();
      const wanted = (pushed: AppSyncableRowEntry, at: HLCTimestamp) => {
        const won = compareHLC(at, pushed.timestamp) > 0 && claimed(at);
        if (won) waiting.add(pushed);
        return won;
      };
      for await (const { pushed, stored } of from.applier.readRows(lost.appRows, wanted, room)) {
        if (fits(stored, pushed.timestamp)) page.appSyncableRows.push(stored);
        else if (leftOut[pushed.timestamp.nodeId]) {
          // The rows after this one can be as large, and each costs memory.
          for (const { timestamp } of waiting) leaveOut(timestamp);
          break;
        }
        waiting.delete(pushed);
      }
    }
  } catch (err) {
    console.warn(
      `[sync] could not read the versions that won over a push: ${(err as Error).message}`,
    );
  }
  return leftOut;
}
