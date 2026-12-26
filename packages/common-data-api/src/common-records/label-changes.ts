/** A label write that the data servers and a browser's offline copy have in common. */
import type { HLCClock, HLCTimestamp } from "@starkeep/protocol-primitives";
import type {
  DatabaseAdapter,
  LabelRetraction,
  LabelValueReplacement,
} from "@starkeep/storage-adapter";
import { exceedsTransaction } from "@starkeep/sync-engine";

/**
 * Store one request that replaces the values of some keys and clears others, and
 * answer its time. Both parts share that time, so another device needs both at
 * once, and they land in one transaction.
 *
 * A request that is too large for one transaction becomes two changes, the
 * second with a later time. Each arrives whole. A request fails when one of the
 * two is still too large, and the app sends it in smaller ones.
 */
export async function replaceAndClearLabels(
  db: DatabaseAdapter,
  replacements: readonly Omit<LabelValueReplacement, "hlc">[],
  retractions: readonly Omit<LabelRetraction, "hlc">[],
  clock: Pick<HLCClock, "now">,
): Promise<HLCTimestamp> {
  const replace = (hlc: HLCTimestamp) => replacements.map((r) => ({ ...r, hlc }));
  const clear = (hlc: HLCTimestamp) => retractions.map((r) => ({ ...r, hlc }));

  const hlc = clock.now();
  try {
    await db.batch([
      { type: "replaceLabelValues", replacements: replace(hlc) },
      { type: "retractLabels", retractions: clear(hlc) },
    ]);
    return hlc;
  } catch (error) {
    if (!exceedsTransaction(error) || retractions.length === 0) throw error;
  }
  // Not as batches: a batch counts each retraction as a row, also one that finds
  // no label, and refuses clears that the database takes.
  await db.replaceLabelValues(replace(hlc));
  const later = clock.now();
  await db.retractLabels(clear(later));
  return later;
}
