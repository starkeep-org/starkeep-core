/** Label reads and writes that the data servers and the shared deletion have in common. */
import {
  compareHLC,
  type HLCClock,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  LABEL_QUERY_TARGET,
  decodePageToken,
  rowToLabel,
  type DatabaseAdapter,
  type LabelRetraction,
  type LabelRow,
  type LabelValueReplacement,
  type OrderTerm,
} from "@starkeep/storage-adapter";
import { MAX_CHANGE_ROWS, exceedsTransaction } from "@starkeep/sync-engine";

/**
 * Store one request that replaces the values of some keys and clears others, and
 * answer its time. Both parts share that time, so another device needs both at
 * once, and they land in one transaction.
 *
 * A request that is too large for one transaction becomes two changes, the
 * second with a later time. Each arrives whole.
 */
export async function replaceAndClearLabels(
  db: DatabaseAdapter,
  replacements: readonly Omit<LabelValueReplacement, "hlc">[],
  retractions: readonly Omit<LabelRetraction, "hlc">[],
  clock: Pick<HLCClock, "now">,
): Promise<HLCTimestamp> {
  const replace = (hlc: HLCTimestamp) =>
    ({
      type: "replaceLabelValues",
      replacements: replacements.map((r) => ({ ...r, hlc })),
    }) as const;
  const clear = (hlc: HLCTimestamp) =>
    ({ type: "retractLabels", retractions: retractions.map((r) => ({ ...r, hlc })) }) as const;

  const hlc = clock.now();
  try {
    await db.batch([replace(hlc), clear(hlc)]);
    return hlc;
  } catch (error) {
    if (!exceedsTransaction(error) || replacements.length === 0 || retractions.length === 0) {
      throw error;
    }
  }
  await db.batch([replace(hlc)]);
  const later = clock.now();
  await db.batch([clear(later)]);
  return later;
}

const LABEL_ORDER: readonly OrderTerm[] = ["record_id", "app_id", "key", "value"].map((column) => ({
  column,
  direction: "asc",
  nulls: "last",
}));

/** Every label row of the records, the deleted ones included. */
async function allLabels(db: DatabaseAdapter, recordIds: StarkeepId[]): Promise<RecordLabel[]> {
  const labels: RecordLabel[] = [];
  for (let token: string | null = null; ; ) {
    const page = await db.queryCommonData(
      LABEL_QUERY_TARGET,
      {
        mode: "rows",
        table: "record_labels",
        select: null,
        joins: [],
        where: [{ column: "record_id", predicate: { op: "in", values: recordIds } }],
        order: LABEL_ORDER,
        limit: 3_000,
        pageToken: token === null ? null : decodePageToken(token, LABEL_ORDER),
        include: [],
      },
      { softDeleted: "include" },
    );
    if (page.mode !== "rows") throw new Error("a row query answered an aggregate");
    labels.push(...page.rows.map((row) => rowToLabel(row as unknown as LabelRow)));
    token = page.pageToken;
    if (token === null) return labels;
  }
}

/** The labels of some records, for a deletion or a restore. */
export interface HeldLabels {
  readonly labels: readonly RecordLabel[];
  /**
   * The labels that a deletion or a restore of the cloud stored in parts without
   * its last one, because it stopped or still runs. No mark rose to them, so no
   * device is sent them, until another request stores them under its own time.
   */
  readonly unfinished: ReadonlySet<RecordLabel>;
}

/** The start of the node id of every container of the cloud, and of each change in parts. */
const CLOUD_NODE = "cloud-";

export async function readHeldLabels(
  db: DatabaseAdapter,
  recordIds: StarkeepId[],
): Promise<HeldLabels> {
  const labels = await allLabels(db, recordIds);
  // A request that stops leaves whole parts behind, so fewer labels hold none.
  if (labels.length < MAX_CHANGE_ROWS) return { labels, unfinished: new Set() };
  const marks = await db.getLabelNodeWatermarks();
  const unfinished = labels.filter(({ updatedAt }) => {
    const mark = marks[updatedAt.nodeId];
    return updatedAt.nodeId.startsWith(CLOUD_NODE) && (!mark || compareHLC(updatedAt, mark) > 0);
  });
  return { labels, unfinished: new Set(unfinished) };
}
