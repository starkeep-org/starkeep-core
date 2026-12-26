/**
 * Two stand-ins for one slot, arriving by sync.
 *
 * Two nodes — or two apps on two nodes — can each produce a canonical stand-in
 * for one original while offline, or each produce the same standard size.
 * Different encoders produce different bytes, so the two records have
 * different ids and content hashes cannot merge them. The stores' slot index
 * (`standInSlot` in protocol-primitives) refuses the second one, and an
 * unhandled refusal inside a sync apply would stop sync for the whole channel.
 *
 * ## The rule: the cloud's first commit
 *
 * Either candidate meets the standard, because each was checked against the
 * same expectation when it was written: an original's canonical threshold is
 * stamped before it can take a canonical stand-in and never moves afterwards.
 * So which one wins does not matter — only that every node agrees. The cloud is
 * the one place every stand-in passes through, so its first commit decides:
 *
 * - **At the cloud**, an incoming stand-in whose slot is already held by a
 *   different live stand-in is stored as a tombstone under a fresh cloud
 *   clock. The tombstone sits above the sender's watermark for the cloud, so
 *   the same exchange's response carries it back, and the sender's copy dies
 *   by ordinary last-writer-wins. No protocol change and no special reply.
 * - **At a node**, an incoming stand-in comes from the cloud and therefore
 *   already won there. A local stand-in holding the same slot under a different
 *   id is the loser; the node tombstones it under a fresh local clock before
 *   the winner applies, and that tombstone ships harmlessly on the next push.
 *
 * Tombstoning rather than dropping keeps both halves on the one path sync
 * already trusts: a deleted record is a row with `deletedAt`, and it
 * propagates like any other write.
 */

import type { DataRecord, HLCClock, StarkeepId } from "@starkeep/protocol-primitives";
import { standInSlot } from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "@starkeep/storage-adapter";

/** The live stand-in holding the same slot as `record` under another id. */
export async function slotOccupant(
  db: DatabaseAdapter,
  record: DataRecord,
): Promise<DataRecord | null> {
  return (await slotOccupants(db, [record]))(record);
}

/** {@link slotOccupant} for any of `records`, from one read. */
export async function slotOccupants(
  db: DatabaseAdapter,
  records: readonly DataRecord[],
): Promise<(record: DataRecord) => DataRecord | null> {
  const parents = records.flatMap((r) =>
    standInSlot(r) !== null && r.parentId ? [r.parentId] : [],
  );
  if (parents.length === 0) return () => null;
  const { records: live } = await db.query({
    filters: [
      { field: "parentId", operator: "in", value: [...new Set(parents)] },
      { field: "standInRole", operator: "in", value: ["canonical", "smaller"] },
      { field: "deletedAt", operator: "isNull" },
    ],
  });
  // The slot index allows one live stand-in for each slot.
  const slotOf = (r: DataRecord) => `${r.parentId} ${standInSlot(r)}`;
  const bySlot = new Map(live.map((r) => [slotOf(r), r]));
  return (record) => {
    const occupant = standInSlot(record) === null ? undefined : bySlot.get(slotOf(record));
    return occupant && occupant.id !== record.id ? occupant : null;
  };
}

/** `record`, tombstoned by this side under a fresh clock. */
export function tombstoneOf(record: DataRecord, clock: HLCClock): DataRecord {
  const now = clock.now();
  return { ...record, deletedAt: now, updatedAt: now, version: record.version + 1 };
}

/**
 * Responder side: the row to store for an incoming record.
 *
 * The incoming row itself, unless it is a live stand-in whose slot this side
 * already holds — then the incoming row as this side's tombstone, and the
 * occupant's id as `lostTo`, so the reply carries the verdict back. A caller
 * with several rows passes the `occupant` that {@link slotOccupants} found.
 */
export async function admitIncomingStandIn(
  db: DatabaseAdapter,
  incoming: DataRecord,
  clock: HLCClock,
  occupant?: DataRecord | null,
): Promise<{ readonly row: DataRecord; readonly lostTo: StarkeepId | null }> {
  if (occupant === undefined) occupant = await slotOccupant(db, incoming);
  if (!occupant) return { row: incoming, lostTo: null };
  return { row: tombstoneOf(incoming, clock), lostTo: occupant.id };
}

/**
 * Requester side: the row to store for an incoming stand-in from the cloud.
 *
 * A stand-in from the cloud already won its slot there, so a local stand-in
 * holding the same slot is the loser: this node tombstones it under a fresh
 * local clock before the winner lands, and that tombstone ships harmlessly on
 * the next push. Returns the loser so the caller can note the write.
 */
export async function yieldSlotToIncoming(
  db: DatabaseAdapter,
  incoming: DataRecord,
  clock: HLCClock,
): Promise<DataRecord | null> {
  const occupant = await slotOccupant(db, incoming);
  if (!occupant) return null;
  const tombstone = tombstoneOf(occupant, clock);
  await db.put(tombstone);
  return tombstone;
}
