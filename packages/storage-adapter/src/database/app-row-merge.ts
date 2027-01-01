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
  AUTHOR_COLUMN,
  FIELD_HLCS_COLUMN,
  OWNER_COLUMN,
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

/** What a registry entry says of an app's table. */
export interface AppRowTable {
  readonly pkColumns: readonly string[];
  readonly columns: readonly AppColumnInfo[];
  /** Set for a table that all users of the app keep together. */
  readonly changeBy?: string;
  /** Set once the table records the HLC of each field. */
  readonly fieldHlcs?: true;
  /**
   * The fields that the table gained after it was made, also one that the app
   * declares no longer. A new column is empty in every row, so the common HLC
   * of a row says nothing about it: an empty later field without an HLC by name
   * counts as never set. Each write therefore records a later field by name.
   */
  readonly added?: readonly string[];
}

/**
 * The fields of an app's table that carry an HLC of their own: the declared
 * ones, `deleted_at`, and every other field among `stored`, the columns that
 * the table has. A table keeps the column of a field that its app declares no
 * longer, and another device's app can still edit that field.
 *
 * The author of a shared entry is none of them, because no change alters it. A
 * person's own table may have a field of that name.
 */
export function appRowFields(table: AppRowTable, stored: readonly string[] = []): string[] {
  const declared = table.columns.map((c) => c.name);
  const others = stored.filter((name) => name !== FIELD_HLCS_COLUMN && name !== OWNER_COLUMN);
  return [...new Set([...declared, "deleted_at", ...others])].filter(
    (name) =>
      !NO_FIELDS.has(name) &&
      !table.pkColumns.includes(name) &&
      !(table.changeBy !== undefined && name === AUTHOR_COLUMN),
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

/** The value of a field, or undefined where the row lacks it. A field may be named `constructor`. */
function valueOf(row: Readonly<Record<string, unknown>>, field: string): unknown {
  return Object.hasOwn(row, field) ? row[field] : undefined;
}

/** Whether a row holds a value in the field, and not null. */
const holds = (row: Readonly<Record<string, unknown>>, field: string): boolean =>
  (valueOf(row, field) ?? null) !== null;

/** Whether no write has set a field that the table gained later. */
function neverSet(
  added: readonly string[] | undefined,
  field: string,
  row: Readonly<Record<string, unknown>>,
  hlcs: FieldHlcs | null,
): boolean {
  if (!added?.includes(field) || holds(row, field)) return false;
  return (hlcs?.fields.get(field) ?? NEVER) === NEVER;
}

/**
 * The value to store. The HLC that most fields share becomes `rest`, the higher
 * one of a tie, and a field of `added` stands by name in every case. `before`
 * holds the values that this one replaces: their entries for names that are not
 * among the fields stay, the higher one of two.
 */
function write(
  byField: ReadonlyMap<string, string>,
  updatedAt: string,
  before: readonly (FieldHlcs | null)[],
  added: readonly string[] = [],
): string | null {
  const unknown = new Map<string, string>();
  for (const [name, hlc] of before.flatMap((hlcs) => [...(hlcs?.fields ?? [])])) {
    if (!byField.has(name) && hlc >= (unknown.get(name) ?? NEVER)) unknown.set(name, hlc);
  }
  const count = new Map<string, number>();
  for (const hlc of byField.values()) count.set(hlc, (count.get(hlc) ?? 0) + 1);
  let rest = updatedAt;
  for (const [hlc, n] of count) {
    const most = count.get(rest) ?? 0;
    if (n > most || (n === most && hlc > rest)) rest = hlc;
  }
  const listed = [...byField].filter(([name, hlc]) => hlc !== rest || added.includes(name));
  if (rest === updatedAt && listed.length === 0 && unknown.size === 0) return null;
  const fields = Object.fromEntries([...listed, ...unknown]);
  return JSON.stringify({ at: updatedAt, rest, fields });
}

/**
 * The value to store after an app's own write at `updatedAt`. A field that the
 * write names changed, also when its value stays the same: fields that one
 * write names together then stay together. The caller names `deleted_at` when
 * the write deletes the row or brings it back.
 */
export function recordFieldHlcs(change: {
  /** From {@link appRowFields}, with the table's columns. */
  readonly fields: readonly string[];
  readonly named: readonly string[];
  /** The stored row before the write, or null for a new row. */
  readonly held: {
    readonly updatedAt: string;
    readonly fieldHlcs: unknown;
    /** Needed beside `added`. */
    readonly row?: Readonly<Record<string, unknown>>;
  } | null;
  readonly updatedAt: string;
  readonly table: string;
  /** See {@link AppRowTable.added}. */
  readonly added?: readonly string[] | undefined;
}): string | null {
  const { fields, named, held, updatedAt, table, added } = change;
  const before = held && read(held.fieldHlcs, held.updatedAt, table);
  return write(
    new Map(
      fields.map((field) => [
        field,
        named.includes(field)
          ? updatedAt
          : held === null || neverSet(added, field, held.row ?? {}, before)
            ? NEVER
            : hlcOf(before, field, held.updatedAt),
      ]),
    ),
    updatedAt,
    [before],
    added,
  );
}

/**
 * The value `fieldHlcs` of a write at `updatedAt`, for a store that sets one more
 * field with the same write.
 */
export function fieldHlcsWith(
  fieldHlcs: unknown,
  field: string,
  updatedAt: string,
  table: string,
): string | null {
  const hlcs = read(fieldHlcs, updatedAt, table);
  // Without a record, every field changed at `updatedAt`.
  if (hlcs === null) return null;
  const fields = Object.fromEntries([...hlcs.fields, [field, updatedAt]]);
  return JSON.stringify({ at: updatedAt, rest: hlcs.rest, fields });
}

/**
 * The HLC of each field of a row, for a store that lays one version over
 * another. A field that nobody has set, or that the row leaves out, has the
 * lowest one, `""`.
 */
export function hlcOfEachField(
  { row, updatedAt, fieldHlcs }: AppRowVersion,
  table: AppRowTable,
  name: string,
): Map<string, string> {
  const hlcs = read(fieldHlcs, updatedAt, name);
  return new Map(
    appRowFields(table).map((field) => [
      field,
      valueOf(row, field) === undefined || neverSet(table.added, field, row, hlcs)
        ? NEVER
        : hlcOf(hlcs, field, updatedAt),
    ]),
  );
}

/** The value to store for a row whose fields have these HLCs. None is later than `updatedAt`. */
export function fieldHlcsOf(byField: ReadonlyMap<string, string>, updatedAt: string) {
  return write(byField, updatedAt, []);
}

/** One version of an app's row, as a store holds it or a peer sent it. */
export interface AppRowVersion {
  readonly row: Readonly<Record<string, unknown>>;
  /** The row's `updated_at`. */
  readonly updatedAt: string;
  readonly fieldHlcs: unknown;
}

/**
 * The value to store beside a row that a peer sent. The sender's version of the
 * app has none of the fields that the row leaves out, so nobody has set them
 * here. `stored` holds the table's columns, as far as the caller knows them.
 */
export function arrivedFieldHlcs(
  { row, updatedAt, fieldHlcs }: AppRowVersion,
  table: AppRowTable,
  name: string,
  stored: readonly string[] = [],
): string | null {
  const sent = read(fieldHlcs, updatedAt, name);
  const rest = sent?.rest ?? updatedAt;
  const fields = new Map(sent?.fields);
  const added = table.added ?? [];
  for (const field of appRowFields(table, [...added, ...stored])) {
    if (fields.has(field) || field === "deleted_at") continue;
    if (valueOf(row, field) === undefined) fields.set(field, NEVER);
    else if (added.includes(field)) fields.set(field, rest);
  }
  if (fields.size === (sent?.fields.size ?? 0)) return sent && (fieldHlcs as string);
  return JSON.stringify({ at: updatedAt, rest, fields: Object.fromEntries(fields) });
}

/**
 * A stored row as it travels. A later field that nobody has set stays out, and
 * the HLCs say so: a peer without the field then takes the row.
 */
export function travellingVersion(
  { row, updatedAt, fieldHlcs }: AppRowVersion,
  table: AppRowTable | undefined,
  name: string,
): { readonly row: Readonly<Record<string, unknown>>; readonly fieldHlcs: string | null } {
  const hlcs = read(fieldHlcs, updatedAt, name);
  const unset = table?.fieldHlcs
    ? (table.added ?? []).filter(
        (f) => Object.hasOwn(row, f) && neverSet(table.added, f, row, hlcs),
      )
    : [];
  if (unset.length === 0) return { row, fieldHlcs: hlcs && (fieldHlcs as string) };
  const fields = new Map([
    ...(hlcs?.fields ?? []),
    ...unset.map((field) => [field, NEVER] as const),
  ]);
  return {
    row: Object.fromEntries(Object.entries(row).filter(([field]) => !unset.includes(field))),
    fieldHlcs: JSON.stringify({
      at: updatedAt,
      rest: hlcs?.rest ?? updatedAt,
      fields: Object.fromEntries(fields),
    }),
  };
}

export type AppRowMerge =
  /** The stored row holds everything that the arriving one holds. */
  | { readonly outcome: "keep" }
  /** The arriving row holds everything that the stored one holds. */
  | { readonly outcome: "take" }
  /**
   * Neither does. `changes` turns the stored row into the merged one: the
   * arriving row's newer fields, and the platform's columns for `timestamp`, a
   * new change of this node. A field that stays is not among them, so no store
   * writes back a value that its driver changed in reading.
   */
  | {
      readonly outcome: "merged";
      readonly timestamp: HLCTimestamp;
      readonly changes: Record<string, unknown>;
      readonly fieldHlcs: string | null;
    };

/**
 * Merge two versions of one row: the higher HLC wins each field, and a value
 * wins over an empty field with the same HLC. The function never compares two
 * values, because the stores return booleans and timestamps in different forms.
 *
 * One HLC names one write, so a side that is empty under the HLC of a value lost
 * it: a platform from before later fields merged a row into a table without the
 * field, dropped the value and kept its HLC. A field that somebody emptied has
 * the HLC of that write. A held field with the value `undefined` is one that the
 * store did not read, and there the HLCs decide alone.
 *
 * A row's `updated_at` never falls, and one `updated_at` names one content. A
 * merged row therefore gets a new one, above both, and the normal scan carries
 * the row to every device. The function has no effect but on the clock.
 */
export function mergeAppRows(
  held: AppRowVersion,
  incoming: AppRowVersion,
  context: {
    readonly info: AppRowTable;
    readonly clock: HLCClock;
    readonly table: string;
    /**
     * Whether a row that takes something from the arriving one always counts as
     * a new change of this node, so the answer is never "take".
     */
    readonly ownChange?: boolean;
  },
): AppRowMerge {
  const { info, clock, table, ownChange } = context;
  // An app can declare a field before its table has the column. Such a field
  // has no value here, and a time for it would make each row win over the other.
  const fields = appRowFields(info, Object.keys(held.row)).filter(
    (field) => Object.hasOwn(held.row, field) || Object.hasOwn(incoming.row, field),
  );
  const ours = read(held.fieldHlcs, held.updatedAt, table);
  const theirs = read(incoming.fieldHlcs, incoming.updatedAt, table);
  const byField = new Map<string, string>();
  const newer: Record<string, unknown> = {};
  let heldHasAll = true;
  let incomingHasAll = true;
  for (const field of fields) {
    const our = neverSet(info.added, field, held.row, ours)
      ? NEVER
      : hlcOf(ours, field, held.updatedAt);
    const their =
      valueOf(incoming.row, field) === undefined ? NEVER : hlcOf(theirs, field, incoming.updatedAt);
    const tie = our === their && valueOf(held.row, field) !== undefined;
    if (their > our || (tie && holds(incoming.row, field) && !holds(held.row, field))) {
      heldHasAll = false;
      newer[field] = incoming.row[field];
    } else if (our > their || (tie && holds(held.row, field) && !holds(incoming.row, field))) {
      incomingHasAll = false;
    }
    byField.set(field, their > our ? their : our);
  }
  if (heldHasAll && (ownChange || held.updatedAt >= incoming.updatedAt)) return { outcome: "keep" };
  if (incomingHasAll && !ownChange && incoming.updatedAt > held.updatedAt) {
    return { outcome: "take" };
  }

  clock.receive(deserializeHLC(held.updatedAt));
  clock.receive(deserializeHLC(incoming.updatedAt));
  const timestamp = clock.now();
  const updatedAt = serializeHLC(timestamp);
  return {
    outcome: "merged",
    timestamp,
    changes: { ...newer, updated_at: updatedAt, node_id: timestamp.nodeId },
    fieldHlcs: write(byField, updatedAt, [ours, theirs], info.added),
  };
}
