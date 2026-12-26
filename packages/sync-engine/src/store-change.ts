/**
 * How a responder stores the rows of a change: all of them, or none.
 *
 * The rows of a change share one time, and a peer's watermark can only say
 * "everything up to this time". A peer that read half of a change would never
 * ask for the rest (`specs/exchange-round`, finding 2).
 */
import {
  compareHLC,
  isValidLabelValue,
  LABEL_KEY_MAX_LENGTH,
  type HLCTimestamp,
  type RecordLabel,
} from "@starkeep/protocol-primitives";
import type { BatchOperation, DatabaseAdapter } from "@starkeep/storage-adapter";

/**
 * The most rows of a change that one transaction stores. Aurora DSQL changes at
 * most 3,000 rows in one, and the writers' marks count as well. It also takes at
 * most 10 MB, which about 1,900 labels with the longest values fill. Only the
 * database can count those bytes, so {@link storeChange} waits for its refusal.
 */
export const MAX_CHANGE_ROWS = 2_500;

export interface ChangeRows {
  /** The writes of the records and of their metadata, each of one row. */
  readonly operations: readonly BatchOperation[];
  readonly labels: readonly RecordLabel[];
  /**
   * The time of the change, for each table in which it has a row. A row counts
   * here also when it needs no write, because an earlier try may have stored it.
   * Several changes that share a transaction name the time of each record. Their
   * labels name their own times, so the last one is enough.
   */
  readonly at: {
    readonly records?: readonly HLCTimestamp[];
    readonly labels?: readonly HLCTimestamp[];
  };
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
 * Store a change, in one transaction or in parts: above {@link MAX_CHANGE_ROWS},
 * and when the database refuses a transaction for its size. The marks rise with
 * the last part, so until then no peer is sent any part, and after a stop the
 * peer sends the whole change again. The last transaction raises them to the time
 * of the change in each of its tables, whichever try stored the rows. It raises no
 * mark to the time of another change, because a part of that one may still be
 * missing.
 *
 * Only rows of one time can be stored in parts, because `holdBack` holds back
 * the mark of one time. With rows of several times, one transaction takes them
 * all, or the database's refusal goes to the caller.
 *
 * A value that the database refuses would fail the change at every push and
 * hold back every later change of its writer. The change is then stored without
 * the refused labels and, when that is not enough, without its metadata. A
 * record that the database refuses still fails the change. Rows of several times
 * keep their metadata and fail together, because one refused value would cost
 * all of them their metadata.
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
      const less = withoutRefused(rest, error);
      if (less === null) throw error;
      if (less.operations !== rest.operations && !timeOf(rest)) throw error;
      refusal ??= error;
      rest = less;
    }
  }
}

/** The time that all rows of `change` share, or null when they have several. */
function timeOf({ at, labels }: ChangeRows): HLCTimestamp | null {
  const [time, ...others] = [
    ...(at.records ?? []),
    ...(at.labels ?? []),
    ...labels.map((l) => l.updatedAt),
  ];
  return time && others.every((other) => compareHLC(other, time) === 0) ? time : null;
}

/** Whether every part was stored. The labels that won go into `won`. */
async function storeParts(
  db: DatabaseAdapter,
  change: ChangeRows,
  won: RecordLabel[],
): Promise<boolean> {
  const { operations, labels, at } = change;
  const rows = operations.length + labels.length;
  const time = timeOf(change);
  let size = time ? MAX_CHANGE_ROWS : rows;
  for (let from = 0; ; ) {
    const to = Math.min(from + size, rows);
    const inLabels = (row: number) => Math.max(row - operations.length, 0);
    const part: BatchOperation[] = [
      ...operations.slice(from, to),
      { type: "putLabels", labels: labels.slice(inLabels(from), inLabels(to)) },
    ];
    const last = to === rows;
    try {
      const options = last || !time ? { raise: at } : { holdBack: time };
      const result = await db.batch(part, options);
      won.push(...result.labels);
      if (!result.stored || last) return result.stored;
      from = to;
    } catch (error) {
      if (!time || !exceedsTransaction(error) || to - from <= 1) throw error;
      // The later parts keep the smaller size, because their rows are alike and
      // each refused transaction costs its time.
      size = Math.ceil((to - from) / 2);
    }
  }
}

/**
 * Whether a transaction changes more rows, or more bytes, than Aurora DSQL takes
 * in one. The database answers its other limits with the same SQLSTATE, such as
 * `key size too large`, so the text decides.
 */
export function exceedsTransaction(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "54000" && /transaction (row|size) limit/i.test(String(message));
}

/** Whether a value has the wrong form: SQLSTATE class 22, such as a zero byte in a text. */
function refusesForm(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^22...$/.test(code);
}

/**
 * Whether one value or one row alone is too large for Aurora DSQL: a text above
 * 1 MiB, a row above 2 MiB, or the columns of an index above 1 KiB.
 */
function refusesLength(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "54000" && /(key|row|column) size|datatype limit/i.test(String(message));
}

/**
 * The change without what can hold the refused value. Null when nothing is left
 * to leave out, or when the error refuses no value.
 */
function withoutRefused(change: ChangeRows, error: unknown): ChangeRows | null {
  const tooLong = refusesLength(error);
  if (!tooLong && !refusesForm(error)) return null;
  // Every column of a label is a text, and Postgres refuses only one character
  // in a text. A label within the limits of `validateLabelWrite` fits its
  // indexes. So the refused labels show without another try for each.
  const refused = (l: RecordLabel) =>
    tooLong
      ? l.key.length > LABEL_KEY_MAX_LENGTH || !isValidLabelValue(l.value)
      : [l.recordId, l.appId, l.key, l.value, l.recordType].some((v) => v.includes("\u0000"));
  const labels = change.labels.filter((l) => !refused(l));
  if (labels.length < change.labels.length) return { ...change, labels };
  const operations = change.operations.filter((o) => o.type !== "putMetadata");
  return operations.length < change.operations.length ? { ...change, operations } : null;
}

/** Whether another writer took the unique place of a row, such as a stand-in's slot. */
export function losesUniquePlace(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "23505";
}

/**
 * Whether the database refused a row, by its value, its place, a grant or a
 * limit, and still takes other rows. A lost connection or a timeout is no such
 * refusal: it can meet every transaction, and each repeat costs its time.
 */
export function refusesRow(error: unknown): boolean {
  return /^(22|23|42|54)...$/.test(String((error as { code?: unknown } | null)?.code));
}

/**
 * Whether a smaller transaction can succeed where this one failed: a conflict
 * with another writer that outlasted the store's own tries (40001, and `OC…` of
 * Aurora DSQL), or a refusal by {@link exceedsTransaction}.
 */
export function fitsWhenSmaller(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code);
  return /^(40001$|OC)/.test(code) || exceedsTransaction(error);
}
