import type { DataRecord, HLCClock } from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "./adapter.js";

/** Attempts at a record that other writers keep changing. */
export const GUARDED_WRITE_ATTEMPTS = 5;

/** The columns an automatic write may set. */
export type RecordFacts = Partial<
  Pick<DataRecord, "fidelity" | "canonicalThreshold" | "selfCanonical">
>;

/**
 * Record facts about a live record, under a fresh change time.
 *
 * `read` is the row the caller holds. The write lands only on that row. When
 * another write came first, `change` runs again on what the store holds now, so
 * a deletion stays, and so does a fact that the other write recorded. `change`
 * answers null when nothing is left to do.
 *
 * `version` stays: it tells a restore from an automatic write, and a derived
 * fact is not a new revision of the record.
 *
 * Answers the record as stored, or null when the record is deleted.
 */
export async function changeLiveRecord(
  db: Pick<DatabaseAdapter, "get" | "putSnapshot">,
  read: DataRecord,
  clock: Pick<HLCClock, "now" | "receive">,
  change: (record: DataRecord) => RecordFacts | null = () => ({}),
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
    const next: DataRecord = { ...held, ...facts, updatedAt: clock.now() };
    if (await db.putSnapshot(next, { replaces: held.updatedAt })) return next;
    held = await db.get(read.id);
  }
  throw new Error(`record ${read.id} kept changing during ${GUARDED_WRITE_ATTEMPTS} writes`);
}
