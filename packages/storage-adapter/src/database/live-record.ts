import type { DataRecord, HLCClock, MetadataRow } from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "./adapter.js";
import type { BatchOperation } from "./types.js";

/** Attempts at a record that other writers keep changing. */
export const GUARDED_WRITE_ATTEMPTS = 5;

/** The columns an automatic write may set. */
export type RecordFacts = Partial<
  Pick<DataRecord, "fidelity" | "canonicalThreshold" | "selfCanonical" | "version">
>;

/**
 * Record facts about a live record, under a fresh change time.
 *
 * `read` is the row the caller holds. The write lands only on that row. When
 * another write came first, `change` runs again on what the store holds now, so
 * a deletion stays, and so does a fact that the other write recorded. `change`
 * answers null when nothing is left to do.
 *
 * The write never passes for a restore. On a row that older code wrote, it
 * fixes `liveSince` at the change time before the write, which is the time that
 * counted until now.
 *
 * `along` lands in the transaction of the write, or not at all.
 *
 * Answers the record as stored, or null when the record is deleted.
 */
export async function changeLiveRecord(
  db: Pick<DatabaseAdapter, "get" | "putSnapshot" | "batch">,
  read: DataRecord,
  clock: Pick<HLCClock, "now" | "receive">,
  change: (record: DataRecord) => RecordFacts | null = () => ({}),
  along: readonly BatchOperation[] = [],
): Promise<DataRecord | null> {
  let held: DataRecord | null = read;
  for (let attempt = 1; attempt <= GUARDED_WRITE_ATTEMPTS; attempt += 1) {
    if (held === null) return null;
    // The row may come from a device whose clock runs ahead of this one, and
    // the caller's next write must be later, also after a deletion.
    clock.receive(held.updatedAt);
    if (held.deletedAt) return null;
    const facts = change(held);
    if (facts === null) return held;
    const liveSince = held.liveSince ?? held.updatedAt;
    const next: DataRecord = { ...held, ...facts, liveSince, updatedAt: clock.now() };
    const replaces = held.updatedAt;
    const stored =
      along.length === 0
        ? await db.putSnapshot(next, { replaces })
        : (await db.batch([...along, { type: "putSnapshot", record: next, replaces }])).stored;
    if (stored) return next;
    held = await db.get(read.id);
  }
  throw new Error(`record ${read.id} kept changing during ${GUARDED_WRITE_ATTEMPTS} writes`);
}

/**
 * Write a metadata row, and move the record's change time in the same
 * transaction. The sync scan reads that time, so without the move no other
 * device ever gets the row, also after a stop between the two writes. The
 * record's `version` stays, because a derived fact is no new revision.
 *
 * Writes nothing for a deleted record. A row without a record is stored alone.
 *
 * Answers the record as stored, or null when no live record holds the row.
 */
export async function putRecordMetadata(
  db: Pick<DatabaseAdapter, "get" | "putSnapshot" | "batch" | "putMetadata">,
  recordType: string,
  row: MetadataRow,
  clock: Pick<HLCClock, "now" | "receive">,
): Promise<DataRecord | null> {
  const read = await db.get(row.recordId);
  if (read === null) {
    await db.putMetadata(recordType, row);
    return null;
  }
  return changeLiveRecord(db, read, clock, () => ({}), [{ type: "putMetadata", recordType, row }]);
}
