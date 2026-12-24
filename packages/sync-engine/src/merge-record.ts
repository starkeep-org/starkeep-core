import {
  compareHLC,
  type DataRecord,
  type HLCClock,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";

export interface MergedRecord {
  /** What this side holds afterwards. */
  readonly row: DataRecord;
  /** Whether {@link row} differs from the held copy and needs a write. */
  readonly write: boolean;
}

const later = (a: HLCTimestamp, b: HLCTimestamp): HLCTimestamp => (compareHLC(a, b) >= 0 ? a : b);

/**
 * When a member last added or restored the record. A copy that older code
 * wrote does not say. Its last change counts instead, as that code decided.
 */
function liveSinceOf(record: DataRecord): HLCTimestamp {
  return record.liveSince ?? (record.deletedAt ? record.createdAt : record.updatedAt);
}

/**
 * Settle two copies of one record that may not know of each other.
 *
 * A record lives when a member added or restored it after its last deletion.
 * The merge keeps the later `liveSince` and the later `deletedAt`, so the order
 * in which copies arrive never matters. Every other field comes from the copy
 * with the later change time.
 *
 * Peers find a row by its change time. A result that says something else about
 * life or deletion than the later copy therefore gets a new time, or the device
 * that wrote the later copy would never hear of it. `deletedAt` never moves.
 */
export function mergeRecord(
  held: DataRecord,
  incoming: DataRecord,
  clock: Pick<HLCClock, "now" | "receive">,
): MergedRecord {
  const order = compareHLC(incoming.updatedAt, held.updatedAt);
  if (order === 0) return { row: held, write: false };
  const newest = order > 0 ? incoming : held;

  const liveSince = later(liveSinceOf(held), liveSinceOf(incoming));
  const deletion =
    held.deletedAt && incoming.deletedAt
      ? later(held.deletedAt, incoming.deletedAt)
      : (held.deletedAt ?? incoming.deletedAt);
  const deletedAt = deletion && compareHLC(deletion, liveSince) > 0 ? deletion : null;

  const same =
    // A time that older code left out is filled in without a new change time.
    (!newest.liveSince || compareHLC(liveSince, newest.liveSince) === 0) &&
    (deletedAt && newest.deletedAt
      ? compareHLC(deletedAt, newest.deletedAt) === 0
      : deletedAt === newest.deletedAt);
  if (same && newest === held) return { row: held, write: false };
  const row: DataRecord = { ...newest, liveSince, deletedAt };
  if (same) return { row, write: true };
  clock.receive(held.updatedAt);
  clock.receive(incoming.updatedAt);
  return { row: { ...row, updatedAt: clock.now() }, write: true };
}
