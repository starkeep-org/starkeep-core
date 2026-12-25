/**
 * How a responder stores the rows of one change: all of them, or none.
 *
 * The rows of a change share one time, and a peer's watermark can only say
 * "everything up to this time". A peer that read half of a change would never
 * ask for the rest (`specs/exchange-round`, finding 2).
 */
import type { HLCTimestamp, RecordLabel } from "@starkeep/protocol-primitives";
import type { BatchOperation, BatchOptions, DatabaseAdapter } from "@starkeep/storage-adapter";

/**
 * The most rows of a change that one transaction stores. Aurora DSQL changes at
 * most 3,000 rows in one, and the writers' marks count as well.
 */
export const MAX_CHANGE_ROWS = 2_500;

export interface ChangeRows {
  /** The writes of the records and of their metadata, each of one row. */
  readonly operations: readonly BatchOperation[];
  readonly labels: readonly RecordLabel[];
  /**
   * The time of the change, for each table in which it has a row. A row counts
   * here also when it needs no write, because an earlier try may have stored it.
   */
  readonly at: { readonly records?: HLCTimestamp; readonly labels?: HLCTimestamp };
}

export interface StoredChange {
  /** False when another writer changed a record since the caller read it. */
  readonly stored: boolean;
  /** The labels that won, also when `stored` is false. */
  readonly labels: readonly RecordLabel[];
  /** The database's error, when the change is stored without the values it refuses. */
  readonly refusal?: unknown;
}

/**
 * Store a change, in one transaction or, above {@link MAX_CHANGE_ROWS}, in
 * parts. The marks rise with the last part, so until then no peer is sent any
 * part, and after a stop the peer sends the whole change again. The last
 * transaction raises them to the time of the change in each of its tables,
 * whichever try stored the rows. It raises no mark to the time of another
 * change, because a part of that one may still be missing.
 *
 * A value that the database refuses would fail the change at every push and
 * hold back every later change of its writer. The change is then stored without
 * the refused labels and, when that is not enough, without its metadata. A
 * record that the database refuses still fails the change.
 */
export async function storeChange(db: DatabaseAdapter, change: ChangeRows): Promise<StoredChange> {
  // Kept across the tries: the next one finds the labels of a stored part there
  // already, and reports them no more.
  const won: RecordLabel[] = [];
  let refusal: unknown;
  for (let rest = change; ; ) {
    try {
      return { stored: await storeParts(db, rest, won), labels: won, refusal };
    } catch (error) {
      const less = refusesValue(error) ? withoutRefused(rest) : null;
      if (less === null) throw error;
      refusal ??= error;
      rest = less;
    }
  }
}

/** Whether every part was stored. The labels that won go into `won`. */
async function storeParts(
  db: DatabaseAdapter,
  { operations, labels, at }: ChangeRows,
  won: RecordLabel[],
): Promise<boolean> {
  const store = async (part: BatchOperation[], options: BatchOptions) => {
    const result = await db.batch(part, options);
    won.push(...result.labels);
    return result.stored;
  };
  if (operations.length + labels.length <= MAX_CHANGE_ROWS) {
    return store([...operations, { type: "putLabels", labels }], { raise: at });
  }
  const parts: BatchOperation[][] = [];
  for (let i = 0; i < operations.length; i += MAX_CHANGE_ROWS) {
    parts.push(operations.slice(i, i + MAX_CHANGE_ROWS));
  }
  for (let i = 0; i < labels.length; i += MAX_CHANGE_ROWS) {
    parts.push([{ type: "putLabels", labels: labels.slice(i, i + MAX_CHANGE_ROWS) }]);
  }
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const options = last ? { raise: at } : { holdBack: at.records ?? at.labels! };
    if (!(await store(part, options))) return false;
  }
  return true;
}

/**
 * Whether the database refused a value itself: SQLSTATE class 22, such as a
 * zero byte in a text or a fraction in a column of whole numbers.
 */
function refusesValue(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^22...$/.test(code);
}

/** The change without what can hold a refused value, or null when nothing is left to leave out. */
function withoutRefused(change: ChangeRows): ChangeRows | null {
  // Every column of a label is a text, and Postgres refuses only one character
  // in a text. So the refused labels show without another try for each.
  const labels = change.labels.filter(
    (l) => ![l.recordId, l.appId, l.key, l.value, l.recordType].some((v) => v.includes("\u0000")),
  );
  if (labels.length < change.labels.length) return { ...change, labels };
  const operations = change.operations.filter((o) => o.type !== "putMetadata");
  return operations.length < change.operations.length ? { ...change, operations } : null;
}

/** Whether another writer took the unique place of a row, such as a stand-in's slot. */
export function losesUniquePlace(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "23505";
}
