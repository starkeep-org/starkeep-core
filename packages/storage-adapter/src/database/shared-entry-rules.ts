/**
 * The judgment about one write to a table that all users of an app keep
 * together. The cloud and a computer with a copy both call it, so they refuse
 * the same writes with the same code.
 */
import {
  AUTHOR_COLUMN,
  ENTRY_TOO_LARGE,
  NOT_AUTHOR,
  PARENT_DELETED,
  READ_ONLY,
  SHARED_ENTRY_MAX_BYTES,
  sharedEntryBytes,
  type AppGroup,
} from "@starkeep/protocol-primitives";
import { appRowFields, type AppRowTable } from "./app-row-merge.js";
import {
  classifySkippedWrite,
  keyedWhereFor,
  type RowSkipReason,
  type RowWriteConditions,
  type StoredRow,
} from "./app-syncable-rows.js";

/** The person that a write acts for. */
export interface SharedEntryWriter {
  readonly personId: string;
  /** Whether the person may write at all. A group has people who can only read. */
  readonly mayWrite: boolean;
  /**
   * An admin among all users of the app, and the owner of a group, may delete
   * every entry, and still change only the own ones.
   */
  readonly mayDeleteAny: boolean;
}

/** What the list of a group lets the person do with its entries. */
export const writerInGroup = (personId: string, can: AppGroup["can"]): SharedEntryWriter => ({
  personId,
  mayWrite: can === "owner" || can === "write",
  mayDeleteAny: can === "owner",
});

/** The person can only read the group. */
export class ReadOnly extends Error {
  override readonly name = "ReadOnly";
  readonly code = READ_ONLY;
  constructor() {
    super("You can only read this group");
  }
}

/** The person tried to change an entry of another person, and the rule is "author". */
export class NotTheAuthor extends Error {
  override readonly name = "NotTheAuthor";
  readonly code = NOT_AUTHOR;
  constructor() {
    super("Only the person who added the entry may change it");
  }
}

/** The entry belongs to one that somebody deleted, so it has no place. */
export class ParentDeleted extends Error {
  override readonly name = "ParentDeleted";
  readonly code = PARENT_DELETED;
  constructor() {
    super("Somebody deleted what this entry belongs to");
  }
}

/** The write would make the entry larger than one entry may be. */
export class EntryTooLarge extends Error {
  override readonly name = "EntryTooLarge";
  readonly code = ENTRY_TOO_LARGE;
  constructor() {
    super(`An entry may hold at most ${SHARED_ENTRY_MAX_BYTES / 1024} KiB`);
  }
}

/** The registry holds a rule from a later installer, so nobody can judge a write. */
export class UnknownChangeRule extends Error {
  override readonly name = "UnknownChangeRule";
  constructor(table: string) {
    super(`This cloud does not know who may change "${table}". Update Starkeep.`);
  }
}

type SharedTable = AppRowTable & { readonly name: string; readonly numberedBy?: string };
type WriteOp = "insert" | "update" | "delete";

/**
 * Whether the rule lets the person make such a write to an entry of anybody. It
 * throws for a person who may write nothing, also over an own entry.
 */
export function mayWriteAnyEntry(
  { name, changeBy }: SharedTable,
  op: WriteOp,
  writer: SharedEntryWriter,
): boolean {
  if (!writer.mayWrite) throw new ReadOnly();
  if (changeBy !== "author" && changeBy !== "everyone") throw new UnknownChangeRule(name);
  return changeBy === "everyone" || (op === "delete" && writer.mayDeleteAny);
}

/**
 * Whether an entry fits after a write that leaves it with these values. The
 * whole entry counts, because small changes can add up.
 */
export function requireEntryFits(
  table: SharedTable,
  stored: readonly string[],
  after: Readonly<Record<string, unknown>>,
): void {
  // An app may name a column `constructor`.
  const values = new Map(Object.entries(after));
  const columns = [...table.pkColumns, ...appRowFields(table, stored)];
  if (sharedEntryBytes(columns.map((column) => values.get(column))) > SHARED_ENTRY_MAX_BYTES) {
    throw new EntryTooLarge();
  }
}

/** One write of a person, with the whole key and the values that it sends beside it. */
export interface SharedEntryWrite {
  readonly op: WriteOp;
  readonly key: Readonly<Record<string, unknown>>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly conditions: RowWriteConditions;
}

/**
 * Null when the write goes on, and otherwise why it changes nothing. A write
 * that the person may not make throws.
 */
export function judgeSharedWrite(
  table: SharedTable,
  { op, key, values, conditions }: SharedEntryWrite,
  writer: SharedEntryWriter,
  stored: StoredRow,
): RowSkipReason | null {
  const held = stored.row;
  const anyAuthor = mayWriteAnyEntry(table, op, writer);
  // First, so that no other answer tells about an entry that the person may not change.
  if (held && !anyAuthor && held[AUTHOR_COLUMN] !== writer.personId) throw new NotTheAuthor();
  const skipped = classifySkippedWrite(op, held, conditions);
  // "superseded" says that no condition stands in the way, because the new
  // time is always the later one.
  const goesOn = skipped === "superseded" || (op === "insert" && skipped === "missing");
  if (!goesOn) return skipped;
  if (op !== "delete") requireEntryFits(table, stored.columns, { ...held, ...key, ...values });
  return null;
}

/** The part of an app's write that {@link sharedEntryKey} and {@link sharedEntryValues} read. */
interface NamedWrite {
  readonly op: WriteOp;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly where?: Readonly<Record<string, unknown>>;
}

/**
 * The whole key that a write names. A change names its key and nothing else,
 * because the rule judges one entry, and it leaves the key as it is.
 */
export function sharedEntryKey(
  entry: NamedWrite,
  { pkColumns, name }: SharedTable,
): Record<string, unknown> {
  const source = (entry.op === "insert" ? entry.row : entry.where) ?? {};
  const key = keyedWhereFor(source, pkColumns);
  const columns = pkColumns.join(", ");
  if (key === null) throw new Error(`A write to "${name}" names the whole key: ${columns}`);
  if (entry.op === "insert") return key;
  if (Object.keys(source).length > pkColumns.length) {
    throw new Error(`A change of an entry in "${name}" names the key alone: ${columns}`);
  }
  if (pkColumns.some((c) => entry.row?.[c] !== undefined && entry.row[c] !== key[c])) {
    throw new Error(`The key of an entry in "${name}" never changes: ${columns}`);
  }
  return key;
}

/**
 * The columns that a write names, without the key, and without the author and the
 * number, which Starkeep alone sets. An app may name one `constructor`.
 */
export function sharedEntryValues(
  entry: NamedWrite,
  key: Readonly<Record<string, unknown>>,
  { numberedBy }: Pick<SharedTable, "numberedBy">,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entry.row ?? {}).filter(
      ([column]) =>
        column !== AUTHOR_COLUMN && column !== numberedBy && !Object.hasOwn(key, column),
    ),
  );
}
