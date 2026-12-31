/**
 * How large an entry of a person's own app data may be when an app saves it.
 * The cloud's database refuses a larger one, and the entries that the app saves
 * after it then never leave the device. A computer and a browser's copy store
 * far more, so every store judges the app's own writes by this one rule.
 *
 * A row that arrives through the sync never meets the rule, because a refusal
 * there stops the sync.
 */
import { ENTRY_TOO_LARGE, FIELD_HLCS_COLUMN, OWNER_COLUMN } from "@starkeep/protocol-primitives";
import {
  classifySkippedWrite,
  type KeyedRowEntry,
  type RowWriteConditions,
  type StoredRow,
} from "./app-syncable-rows.js";
import { bytesInReply } from "./reply-bytes.js";

/** The bytes of one text in UTF-8. Aurora DSQL stores at most 1 MiB. */
export const OWN_TEXT_MAX_BYTES = 1_000_000;

/** The bytes of all values, the platform's included. Aurora DSQL stores at most 2 MiB. */
export const OWN_ENTRY_MAX_BYTES = 2_000_000;

/**
 * The bytes of the entry in a sync request (`bytesInReply`), less than one
 * request may hold (`MAX_REQUEST_BYTES` of the sync engine). Only an entry with
 * very many quotation marks, backslashes or line breaks gets here first.
 */
export const OWN_ENTRY_MAX_REQUEST_BYTES = 2_400_000;

/** The app's write would leave an entry that the cloud cannot store. */
export class OwnEntryTooLarge extends Error {
  override readonly name = "OwnEntryTooLarge";
  readonly code = ENTRY_TOO_LARGE;
}

/** The columns that no app fills, in lower case. */
const PLATFORM_COLUMNS: ReadonlySet<string> = new Set([
  "updated_at",
  "deleted_at",
  "node_id",
  FIELD_HLCS_COLUMN,
  OWNER_COLUMN,
]);

type Values = ReadonlyMap<string, unknown>;

const encoder = new TextEncoder();

function valueBytes(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (value instanceof Uint8Array) return value.byteLength;
  return encoder.encode(typeof value === "object" ? JSON.stringify(value) : String(value)).length;
}

function sumOf(values: Values, counts: (column: string) => boolean = () => true): number {
  return [...values].reduce(
    (sum, [column, value]) => (counts(column) ? sum + valueBytes(value) : sum),
    0,
  );
}

const appBytes = (values: Values) => sumOf(values, (column) => !PLATFORM_COLUMNS.has(column));

/** The sentence for the limit that the values pass, or null when the entry fits. */
function limitPassed(values: Values): string | null {
  if ([...values.values()].some((value) => valueBytes(value) > OWN_TEXT_MAX_BYTES)) {
    return `One text of an entry may hold at most ${OWN_TEXT_MAX_BYTES / 1e6} MB`;
  }
  if (sumOf(values) > OWN_ENTRY_MAX_BYTES) {
    return `An entry may hold at most ${OWN_ENTRY_MAX_BYTES / 1e6} MB`;
  }
  if (bytesInReply(Object.fromEntries(values)) > OWN_ENTRY_MAX_REQUEST_BYTES) {
    return (
      `An entry may take at most ${OWN_ENTRY_MAX_REQUEST_BYTES / 1e6} MB in a sync request, ` +
      `where a quotation mark, a backslash or a line break takes several bytes`
    );
  }
  return null;
}

/**
 * Throws {@link OwnEntryTooLarge} when an app's own write would leave an entry
 * that is too large. The whole entry after the write counts, because small
 * changes can add up. An entry that is too large already takes a change that
 * leaves the app less in it, so a person can shorten it in steps.
 *
 * `stored` is the row before the write, read in the write's transaction, and
 * `recorded` holds what the write stores in the platform's columns beside the
 * row. A write that changes nothing passes, and the store says why.
 */
export function requireOwnEntryFits(
  entry: KeyedRowEntry,
  conditions: RowWriteConditions,
  stored: StoredRow | undefined,
  recorded: Readonly<Record<string, unknown>> = {},
): void {
  if (entry.op === "delete") return;
  const held = stored?.row;
  const skipped = classifySkippedWrite(entry.op, held, conditions);
  const goesOn = skipped === "superseded" || (entry.op === "insert" && skipped === "missing");
  if (!goesOn) return;
  // SQLite writes the column `title` for the name `Title` too.
  const named = (row: Readonly<Record<string, unknown>> = {}) =>
    Object.entries(row).map(([column, value]) => [column.toLowerCase(), value] as const);
  const before: Values = new Map(named(held));
  const after: Values = new Map([
    ...before,
    ...named(entry.where),
    ...named(entry.row),
    ...named(recorded),
  ]);
  const problem = limitPassed(after);
  if (problem === null) return;
  if (held && limitPassed(before) !== null && appBytes(after) < appBytes(before)) return;
  throw new OwnEntryTooLarge(problem);
}
