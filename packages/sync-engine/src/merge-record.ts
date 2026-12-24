import { compareHLC, type DataRecord, type HLCClock } from "@starkeep/protocol-primitives";

export interface MergedRecord {
  /** What this side holds afterwards. */
  readonly row: DataRecord;
  /** Which copy {@link row} carries, apart from its number and change time. */
  readonly from: "held" | "incoming";
  /** Whether {@link row} differs from the held copy and needs a write. */
  readonly write: boolean;
}

/**
 * Whether a live copy was made by someone who knew of the deletion: the photo
 * was added again after it, or restored after it. A deletion and a restore each
 * raise `version`, so the restore's number is above the deletion's. An automatic
 * write leaves the number alone, and its later change time says nothing about
 * the deletion. Older code raised the number for a photo's size and stamp; the
 * deletion's own raise makes up for one such raise that its device missed.
 */
function outlives(live: DataRecord, deleted: DataRecord): boolean {
  const deletedAt = deleted.deletedAt!;
  return (
    compareHLC(live.createdAt, deletedAt) > 0 ||
    (live.version > deleted.version && compareHLC(live.updatedAt, deletedAt) > 0)
  );
}

function incomingWins(held: DataRecord, incoming: DataRecord): boolean {
  if (held.deletedAt && !incoming.deletedAt) return outlives(incoming, held);
  if (!held.deletedAt && incoming.deletedAt) return !outlives(held, incoming);
  const byDeletion =
    held.deletedAt && incoming.deletedAt ? compareHLC(incoming.deletedAt, held.deletedAt) : 0;
  // One deletion can travel under two change times. The newer one has to win:
  // a fresh time from each side would send the row back and forth for ever.
  return (byDeletion || compareHLC(incoming.updatedAt, held.updatedAt)) > 0;
}

/**
 * Settle two copies of one record that may not know of each other.
 *
 * The newest change wins, except that a deletion stands against every change
 * that had not heard of it. Peers find a row by its change time, so a winner
 * that is the older copy, or that takes over a higher `version`, gets a new
 * time. `deletedAt` never moves, because the time in the Trash counts from it.
 */
export function mergeRecord(
  held: DataRecord,
  incoming: DataRecord,
  clock: Pick<HLCClock, "now" | "receive">,
): MergedRecord {
  const order = compareHLC(incoming.updatedAt, held.updatedAt);
  if (order === 0) return { row: held, from: "held", write: false };

  const from = incomingWins(held, incoming) ? "incoming" : "held";
  const winner = from === "incoming" ? incoming : held;
  const version = Math.max(held.version, incoming.version);
  const isNewer = from === "incoming" ? order > 0 : order < 0;
  if (isNewer && winner.version === version) {
    return { row: winner, from, write: from === "incoming" };
  }
  clock.receive(held.updatedAt);
  clock.receive(incoming.updatedAt);
  return { row: { ...winner, version, updatedAt: clock.now() }, from, write: true };
}
