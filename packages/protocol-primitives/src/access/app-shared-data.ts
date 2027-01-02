import { deserializeHLC } from "../hlc/serialize.js";
import { USER_SEGMENT_PATTERN } from "../storage/object-keys.js";

/**
 * The ID of the one set of users that app shared data knows: every user of the
 * app. It stands where a personal row or key holds the person's ID. A person's
 * ID is a UUID, so the two never meet.
 */
export const EVERYONE_SET_ID = "set-everyone";

/**
 * The ID that stands for every group of a person at once, in the address of the
 * list of groups and of a read over all of them. No group can have it.
 */
export const ALL_GROUPS_ID = "groups";

/** The form of a group's ID, which the app picks. It never meets a person's ID or {@link EVERYONE_SET_ID}. */
export const GROUP_ID_PATTERN =
  /^set-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The field that names the group of an entry in a read over all groups. No column of an app has the name. */
export const GROUP_COLUMN = "group_id";

/** What the owner of a group lets another person do in it. */
export const GROUP_RIGHTS = ["read", "write"] as const;
export type GroupRight = (typeof GROUP_RIGHTS)[number];

/** A group as its people see it. */
export interface AppGroup {
  readonly id: string;
  /** What the asking person can do. */
  readonly can: "owner" | GroupRight;
  /** The ID of the person who created the group. */
  readonly owner: string;
  /** Everybody else in the group, the asking person included. */
  readonly people: readonly { readonly id: string; readonly can: GroupRight }[];
}

/** The IDs of everybody in a group. */
export const peopleOfGroup = ({ owner, people }: AppGroup): string[] => [
  owner,
  ...people.map(({ id }) => id),
];

/** The code of the 403 for a write by a person who can only read the group. */
export const READ_ONLY = "read-only";

/** The code of the 403 for a change of a group's people, or its deletion, by anybody but its owner. */
export const NOT_OWNER = "not-owner";

/** The code of the 409 for a new group with an ID that another group has or had. */
export const GROUP_EXISTS = "group-exists";

/** The column of a shared table in which the platform keeps the ID of the person who added the entry. */
export const AUTHOR_COLUMN = "created_by";

/**
 * The code of the 403 for a change of another person's entry in a shared table
 * whose rule is "author".
 */
export const NOT_AUTHOR = "not-author";

/**
 * How many bytes the values of one shared entry may hold. A read loads up to
 * 500 entries at once, so without a limit one user of the app could store a few
 * large entries and make the list fail for all the others. One letter beyond
 * Latin-1 doubles the memory of its whole text, so 500 entries at the limit can
 * take 16 MB.
 */
export const SHARED_ENTRY_MAX_BYTES = 16 * 1024;

/** The code of the 400 for a write that makes an entry larger than {@link SHARED_ENTRY_MAX_BYTES}. */
export const ENTRY_TOO_LARGE = "entry-too-large";

/** The size of an entry's values, with text in UTF-8. */
export function sharedEntryBytes(values: readonly unknown[]): number {
  const encoder = new TextEncoder();
  return values.reduce<number>((sum, value) => {
    if (value === null || value === undefined) return sum;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return sum + encoder.encode(text).length;
  }, 0);
}

// The part of a sync that carries the shared entries of one app. A browser
// holds a copy of the entries, sends its waiting changes, and gets the cloud's
// judgment and the news of the others. No device sends the part until the browser
// keeps a copy (STA-675).

/** How many changes one request may hold. */
export const SHARED_EXCHANGE_MAX_CHANGES = 100;

/** How many entries one answer holds at most as news. */
export const SHARED_EXCHANGE_MAX_NEWS = 1000;

/** How many bytes of news one answer holds at most. One entry always fits. */
export const SHARED_EXCHANGE_MAX_NEWS_BYTES = 1024 * 1024;

/**
 * How far the time of a change may lie ahead of the cloud's clock. A change
 * further ahead counts as made at its arrival.
 */
export const SHARED_CHANGE_MAX_AHEAD_MS = 5 * 60 * 1000;

/**
 * The highest counter of a time that the cloud follows. One more digit would
 * sort below, and the cloud's own next times still have to fit above it.
 */
const SHARED_CHANGE_MAX_COUNTER = 0xefff;

/** Whether a change claims a time that the cloud does not follow, by the cloud's clock `now`. */
export function isTooFarAhead(at: string, now: number): boolean {
  const { wallTime, counter } = deserializeHLC(at);
  return wallTime > now + SHARED_CHANGE_MAX_AHEAD_MS || counter > SHARED_CHANGE_MAX_COUNTER;
}

/** The code of a browser in which nobody is signed in, or somebody else than the copy's owner. */
export const SHARED_SIGN_IN = "sign-in";

/** The code of a browser that the cloud has not told about a shared table yet. */
export const SHARED_NOT_LOADED = "not-loaded";

/** The code of a refused change to an entry that the cloud does not hold. */
export const SHARED_ENTRY_MISSING = "missing";

/** The code of the 507 for a change that the browser could not store, as on a full disk. */
export const NOT_STORED = "not-stored";

/**
 * The code of a refused change that came after a deletion. The deleted entry is
 * the changed one, or one without which the change has no place. So a text for
 * the person must not say that the changed entry itself was deleted.
 */
export const AFTER_DELETION = "after-deletion";

/**
 * The code of the 409 for an entry that belongs to a deleted one, such as a
 * comment on a deleted task.
 */
export const PARENT_DELETED = "parent-deleted";

/**
 * The code of a refused change to a table that browsers keep no copy of. An
 * unknown table gets the same one, so the answer tells nothing about a table
 * without a copy.
 */
export const NO_SHARED_COPY = "no-copy";

/** The code of a refused change that the entry's table cannot hold. */
export const INVALID_SHARED_CHANGE = "invalid";

/** The fields of one entry that changed in a browser and that no answer has named. */
export interface SharedChange {
  readonly table: string;
  readonly key: Readonly<Record<string, unknown>>;
  /** Whether the entry is new here and the cloud has not answered yet. */
  readonly added: boolean;
  /** Each value with the serialized HLC of its change. A deletion is a change of `deleted_at`. */
  readonly fields: Readonly<Record<string, { readonly value: unknown; readonly at: string }>>;
}

/** An entry as the cloud holds it. */
export interface SharedEntry {
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
  /** The HLC of each field, or null when each one changed at the entry's `updated_at`. */
  readonly fieldHlcs: string | null;
}

/** The cloud's judgment about one change. */
export interface SharedAnswer {
  readonly table: string;
  readonly key: Readonly<Record<string, unknown>>;
  /**
   * - `kept`: the entry holds the change, or a later one of the same field.
   * - `refused`: the fields in `refused` changed nothing, for the reason `code`.
   * - `later`: the cloud could not judge the change, which goes on waiting.
   * - `clock`: the change claims a time too far ahead. It counts from `now`,
   *   once the browser sends it again with this time.
   */
  readonly result: "kept" | "refused" | "later" | "clock";
  readonly refused?: readonly string[];
  readonly code?: string;
  /** The cloud's clock in milliseconds, with `clock` alone. */
  readonly now?: number;
  /** The entry after the judgment, or null when the cloud holds none. Missing with `later` and `clock`. */
  readonly entry?: SharedEntry | null;
}

/**
 * The ID of the data in a shared table that the cloud made before such tables
 * had IDs. A browser whose copy names no ID holds this data.
 */
export const FIRST_DATA_ID = "first";

/** The IDs of `?ids=` of `people`, each one once, `undefined` without it, and null for a wrong one. */
export function askedPeople(value: string | undefined): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  const ids = [...new Set(value.split(",").filter((id) => id !== ""))];
  return ids.every((id) => USER_SEGMENT_PATTERN.test(id)) ? ids : null;
}

export const ASKED_PEOPLE_WRONG = "ids is a list of people's IDs, with commas between";

/** How many authors one answer names at most beside the users. */
export const SHARED_PEOPLE_MAX_ASKED = 100;

/**
 * The names that an app may show. They are the same that the app gets
 * in the browser, and they hold no email address.
 */
export interface SharedPeople {
  /** Everybody with a name who may use the app, in the order of the names. */
  readonly users: readonly { readonly id: string; readonly name: string }[];
  /**
   * The authors that the request asked about, and the ones of the entries in the
   * answer, without those in `users`. One without a `name` has none, or is nobody
   * whom the app knows.
   */
  readonly authors: readonly { readonly id: string; readonly name?: string }[];
}

/** The authors of the entries that one answer brings. */
export function authorsOfAnswer(part: {
  readonly answers: readonly SharedAnswer[];
  readonly news: readonly SharedEntry[];
}): string[] {
  const entries = [...part.answers.flatMap(({ entry }) => entry ?? []), ...part.news];
  return [...new Set(entries.map(({ row }) => String(row[AUTHOR_COLUMN])))];
}

/** The field `shared` of a sync request: the sets of which the browser holds a copy. */
export interface SharedExchangeRequest {
  readonly sets: readonly {
    readonly id: string;
    /** What the last answer for the set held in `mark`, or null for a new copy. */
    readonly mark: string | null;
    readonly changes: readonly SharedChange[];
  }[];
  /** Asks for the names, and for those of these authors, who may use the app no longer. */
  readonly people?: { readonly ids: readonly string[] };
}

/** A set of the person, as an answer names it. */
export type SharedMember =
  | {
      readonly id: string;
      readonly kind: "everyone";
      /** Whether the person may delete another person's entry, as an admin may. */
      readonly mayDeleteAny?: boolean;
    }
  /** With the right and the people, because a new person in a group moves no entry. */
  | ({ readonly kind: "group" } & AppGroup);

/** The field `shared` of the answer. After an `error`, the browser changes nothing. */
export type SharedExchangeAnswer =
  | { readonly error: string }
  | {
      /** Every set of the person. A copy of any other set leaves the browser. */
      readonly member: readonly SharedMember[];
      readonly sets: readonly {
        readonly id: string;
        /** The tables of which browsers keep a copy. Any other one leaves the browser. */
        readonly tables: readonly string[];
        /** The ID of the data in each of these tables. Missing in an answer of an older cloud. */
        readonly data?: Readonly<Record<string, string>>;
        readonly answers: readonly SharedAnswer[];
        readonly news: readonly SharedEntry[];
        /** What the browser has after this answer. It keeps the text and never reads it. */
        readonly mark: string;
        /** Whether the cloud holds more news than this answer. */
        readonly more: boolean;
      }[];
      /**
       * The names for all sets together. Missing when the request did not ask, when
       * the answer had no room, and after a failure.
       */
      readonly people?: SharedPeople;
    };

/** To whom the shared files of an app belong: to all its users, or to groups of them. */
export const SHARED_FILE_KEEPERS = ["everyone", "groups"] as const;
export type SharedFileKeeper = (typeof SHARED_FILE_KEEPERS)[number];

/** The field `files` of an app's manifest under `infraRequirements.appSharedData`. */
export type SharedFilesField = false | SharedFileKeeper | readonly SharedFileKeeper[];

/** Whether an app with this field keeps files for `keeper`. */
export function keepsFilesFor(
  files: SharedFilesField | undefined,
  keeper: SharedFileKeeper,
): boolean {
  return files === keeper || (Array.isArray(files) && files.includes(keeper));
}

// The limits of shared files, which all users of an app or the people of a group
// keep together. Each one stands here alone.

/** How many seconds a link stores or opens a shared file. */
export const SHARED_FILE_LINK_SECONDS = 5 * 60;

/** How many bytes one shared file may hold. */
export const SHARED_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** How many bytes the shared files of one app may hold together, unconfirmed ones included. */
export const SHARED_FILES_MAX_BYTES = 1024 * 1024 * 1024;

/** How many minutes after the start of an upload the app may confirm the file. */
export const SHARED_FILE_CONFIRM_MINUTES = 60;

/**
 * After how many minutes an unconfirmed upload, or what is left of a removed
 * file, may go. It is longer than {@link SHARED_FILE_CONFIRM_MINUTES}, so no
 * cleanup meets a file that the app may still confirm.
 */
export const SHARED_FILE_LEFTOVER_MINUTES = 120;

/** The code of the 403 for a request about shared files that lacks the mark of the app's server. */
export const APP_SERVER_ONLY = "app-server-only";

/** The code of the 400 for a file larger than {@link SHARED_FILE_MAX_BYTES}. */
export const FILE_TOO_LARGE = "file-too-large";

/** The code of the 409 for an upload that would pass {@link SHARED_FILES_MAX_BYTES}. */
export const FILES_FULL = "files-full";

/** The code of the 404 for an ID that no file has, or none that the person may confirm. */
export const NO_SUCH_FILE = "no-such-file";

/** The code of the 409 for confirming a file whose announced bytes are not there. */
export const FILE_NOT_ARRIVED = "not-arrived";
