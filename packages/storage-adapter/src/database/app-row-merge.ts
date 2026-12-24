/**
 * The HLC of each field of an app's row, and the merge of two versions of one
 * row that uses them.
 *
 * `FIELD_HLCS_COLUMN` holds the HLCs as JSON:
 * `{"at": "<updated_at>", "rest": "<HLC>", "fields": {"title": "<HLC>"}}`.
 * `rest` covers every field that `fields` leaves out. An empty value means that
 * every field changed at the row's `updated_at`. A field that no write has
 * named has the lowest HLC, `""`.
 *
 * `at` names the change that the value belongs to. Older code changes a row
 * and leaves the column alone, so a value whose `at` is not the row's
 * `updated_at` counts as empty.
 */
import {
  FIELD_HLCS_COLUMN,
  deserializeHLC,
  serializeHLC,
  type HLCClock,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import type { AppColumnInfo } from "./app-query-types.js";

/** The HLC of a field that no write has named. It sorts below every other. */
const NEVER = "";

const SERIALIZED_HLC = /^[0-9a-f]{12,}:[0-9a-f]{4,}:.+$/;

/** The platform's columns about which a merge never decides field by field. */
const NO_FIELDS: ReadonlySet<string> = new Set(["updated_at", "node_id"]);

interface FieldHlcs {
  readonly at: string;
  readonly rest: string;
  /** A map, because an app may name a field `constructor`. */
  readonly fields: ReadonlyMap<string, string>;
}

/** The fields of an app's table that carry an HLC of their own: the declared ones and `deleted_at`. */
export function appRowFields(table: {
  readonly pkColumns: readonly string[];
  readonly columns: readonly AppColumnInfo[];
}): string[] {
  const names = table.columns.map((c) => c.name);
  return [...new Set([...names, "deleted_at"])].filter(
    (name) => !NO_FIELDS.has(name) && !table.pkColumns.includes(name),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(value: unknown): FieldHlcs | null {
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed["fields"])) return null;
  const { at, rest } = parsed;
  const fields = Object.entries(parsed["fields"]);
  const isHlc = (hlc: unknown): hlc is string =>
    hlc === NEVER || (typeof hlc === "string" && SERIALIZED_HLC.test(hlc));
  if (typeof at !== "string" || !isHlc(rest)) return null;
  if (!fields.every((entry): entry is [string, string] => isHlc(entry[1]))) return null;
  return { at, rest, fields: new Map(fields) };
}

/**
 * The value that belongs to the row's change, or null when every field counts
 * as changed at `updatedAt`. It never throws, because a throw would stop every
 * later row of the same writer. `table` names the table in the log.
 */
function read(value: unknown, updatedAt: string, table: string): FieldHlcs | null {
  if (value === null || value === undefined) return null;
  const hlcs = parse(value);
  if (hlcs && hlcs.at !== updatedAt) return null;
  if (!hlcs || [hlcs.rest, ...hlcs.fields.values()].some((hlc) => hlc > updatedAt)) {
    console.warn(
      `[app-syncable] ${table}: a row's ${FIELD_HLCS_COLUMN} is not valid; ` +
        `every field counts as changed at the row's updated_at`,
    );
    return null;
  }
  return hlcs;
}

/** A stored or arriving value as a store keeps it and sends it on: null unless it is valid and belongs to the row's change. */
export function validFieldHlcs(value: unknown, updatedAt: string, table: string): string | null {
  return read(value, updatedAt, table) === null ? null : (value as string);
}

function hlcOf(hlcs: FieldHlcs | null, field: string, updatedAt: string): string {
  return hlcs === null ? updatedAt : (hlcs.fields.get(field) ?? hlcs.rest);
}

/** The value to store. The HLC that most fields share becomes `rest`, the higher one of a tie. */
function write(byField: ReadonlyMap<string, string>, updatedAt: string): string | null {
  const count = new Map<string, number>();
  for (const hlc of byField.values()) count.set(hlc, (count.get(hlc) ?? 0) + 1);
  let rest = updatedAt;
  for (const [hlc, n] of count) {
    const most = count.get(rest) ?? 0;
    if (n > most || (n === most && hlc > rest)) rest = hlc;
  }
  if (rest === updatedAt && count.size <= 1) return null;
  const fields = Object.fromEntries([...byField].filter(([, hlc]) => hlc !== rest));
  return JSON.stringify({ at: updatedAt, rest, fields });
}

/**
 * The value to store after an app's own write at `updatedAt`. A field that the
 * write names changed, also when its value stays the same: fields that one
 * write names together then stay together. The caller names `deleted_at` when
 * the write deletes the row or brings it back.
 */
export function recordFieldHlcs(change: {
  readonly fields: readonly string[];
  readonly named: readonly string[];
  /** The stored row before the write, or null for a new row. */
  readonly held: { readonly updatedAt: string; readonly fieldHlcs: unknown } | null;
  readonly updatedAt: string;
  readonly table: string;
}): string | null {
  const { fields, named, held, updatedAt, table } = change;
  const before = held && read(held.fieldHlcs, held.updatedAt, table);
  return write(
    new Map(
      fields.map((field) => [
        field,
        named.includes(field)
          ? updatedAt
          : held === null
            ? NEVER
            : hlcOf(before, field, held.updatedAt),
      ]),
    ),
    updatedAt,
  );
}

/** One version of an app's row, as a store holds it or a peer sent it. */
export interface AppRowVersion {
  readonly row: Readonly<Record<string, unknown>>;
  /** The row's `updated_at`. */
  readonly updatedAt: string;
  readonly fieldHlcs: unknown;
}

export type AppRowMerge =
  /** The stored row holds everything that the arriving one holds. */
  | { readonly outcome: "keep" }
  /** The arriving row holds everything that the stored one holds. */
  | { readonly outcome: "take" }
  /** Neither does. `row` holds both sides' newest fields, at `timestamp`, a new change of this node. */
  | {
      readonly outcome: "merged";
      readonly timestamp: HLCTimestamp;
      readonly row: Record<string, unknown>;
      readonly fieldHlcs: string | null;
    };

/**
 * Merge two versions of one row: the higher HLC wins each field. The function
 * compares HLCs only, never values, because the stores return booleans and
 * timestamps in different forms.
 *
 * A row's `updated_at` never falls, and one `updated_at` names one content. A
 * merged row therefore gets a new one, above both, and the normal scan carries
 * the row to every device. The function has no effect but on the clock.
 */
export function mergeAppRows(
  held: AppRowVersion,
  incoming: AppRowVersion,
  context: {
    /** From {@link appRowFields}. */
    readonly fields: readonly string[];
    readonly clock: HLCClock;
    readonly table: string;
  },
): AppRowMerge {
  const { fields, clock, table } = context;
  const ours = read(held.fieldHlcs, held.updatedAt, table);
  const theirs = read(incoming.fieldHlcs, incoming.updatedAt, table);
  const byField = new Map<string, string>();
  const taken: Record<string, unknown> = {};
  let heldHasAll = true;
  let incomingHasAll = true;
  for (const field of fields) {
    const our = hlcOf(ours, field, held.updatedAt);
    const their =
      incoming.row[field] === undefined ? NEVER : hlcOf(theirs, field, incoming.updatedAt);
    if (their > our) {
      heldHasAll = false;
      taken[field] = incoming.row[field];
    } else if (our > their) {
      incomingHasAll = false;
    }
    byField.set(field, their > our ? their : our);
  }
  if (heldHasAll && held.updatedAt >= incoming.updatedAt) return { outcome: "keep" };
  if (incomingHasAll && incoming.updatedAt > held.updatedAt) return { outcome: "take" };

  clock.receive(deserializeHLC(held.updatedAt));
  clock.receive(deserializeHLC(incoming.updatedAt));
  const timestamp = clock.now();
  const updatedAt = serializeHLC(timestamp);
  const row: Record<string, unknown> = {
    ...held.row,
    ...taken,
    updated_at: updatedAt,
    node_id: timestamp.nodeId,
  };
  delete row[FIELD_HLCS_COLUMN];
  return { outcome: "merged", timestamp, row, fieldHlcs: write(byField, updatedAt) };
}
