/**
 * The library in pages, newest change first, from two lists that each know only
 * their own part: this computer's records, and the cloud's.
 *
 * This computer's list sets the order. The cloud's list adds only the files that
 * this computer does not know, each at its own date. Which files a page holds
 * never decides a sync state: `rowsFor` asks the cloud about exactly the files
 * of the page.
 *
 * ## Why nothing gets lost or doubled between two pages
 *
 * Each side continues after its last record, never at a number, so a file added
 * or deleted meanwhile moves no page border. Every file is in one of three
 * places: shown, held in the {@link Position} that a page hands to the next
 * request, or still ahead of both lists. A page shows a file only once both
 * sides have delivered everything newer, and holds the rest.
 *
 * A file can also arrive at a place that a list has already passed, with an old
 * date from another device. {@link refreshPages} runs after each change in the
 * library, and puts such a file on the page or among the held ones.
 */

import {
  ID_BATCH,
  LIST_LIMIT,
  listCloudRecords,
  listRecords,
  localRecordsByIds,
  type CloudRecord,
  type DriveRecord,
} from "./drive-client";
import { cloudInfo, rowsFor, type CloudInfo, type LibraryRow } from "./library-rows";

/** How many files a page shows, so that one request asks the cloud about all of them. */
export const PAGE_SIZE = ID_BATCH;

/** How far one side's list has been read. */
interface Reached {
  token: string | null;
  /** The change time of the last record read. Null before the first. */
  at: string | null;
  done: boolean;
}

/** A file that a list delivered and no page has shown yet. */
interface Held {
  id: string;
  at: string;
  /** What the cloud listed, for a file that this computer does not know. */
  cloud?: CloudRecord;
}

/** Where the next page continues. The browser hands it back unread. */
export interface Position {
  local: Reached;
  cloud: Reached;
  held: Held[];
}

export interface LibraryPage {
  records: LibraryRow[];
  /** Null at the end of the library. */
  next: Position | null;
  /** Every file changed at this time or later has been shown. Null at the end. */
  through: string | null;
  /**
   * Set at the end of a library whose cloud half did not answer: where the
   * list continues once the cloud answers again.
   */
  resume: Position | null;
  cloud: CloudInfo;
}

const START: Reached = { token: null, at: null, done: false };

export async function readPage(type?: string, from?: Position): Promise<LibraryPage> {
  let { local, cloud, held } = from ?? { local: START, cloud: START, held: [] };
  let cloudError: string | null = null;

  const readLocal = async () => {
    const page = await listRecords(PAGE_SIZE, local.token, type);
    local = reached(local, page.records, page.nextCursor);
    held = merged(
      held,
      page.records.map((r) => ({ id: r.id, at: r.updated_at })),
    );
  };
  const readCloud = async () => {
    const page = await listCloudRecords(cloud.token, type).catch((err: unknown) => {
      cloudError = err instanceof Error ? err.message : String(err);
      return null;
    });
    if (!page) return;
    const unknown = await unknownHere(page.records);
    cloud = reached(cloud, page.records, page.nextCursor);
    held = merged(
      held,
      unknown.map((r) => ({ id: r.id, at: r.updated_at, cloud: r })),
    );
  };

  for (;;) {
    const cloudDone = cloud.done || cloudError !== null;
    if (local.done && cloudDone) break;
    // The side that has reached back less far decides what may be shown.
    const localFirst = !local.done && (cloudDone || !isNewer(cloud.at, local.at));
    const cloudFirst = !cloudDone && (local.done || !isNewer(local.at, cloud.at));
    const border = localFirst ? local.at : cloud.at;
    if (border !== null && held.filter((h) => h.at >= border).length >= PAGE_SIZE) break;
    await Promise.all([localFirst ? readLocal() : null, cloudFirst ? readCloud() : null]);
  }

  const shown = held.slice(0, PAGE_SIZE);
  held = held.slice(PAGE_SIZE);
  const { rows, cloud: asked } = await rowsFor(
    shown.map((h) => h.id),
    new Map(shown.flatMap((h) => (h.cloud ? [[h.id, h.cloud]] : []))),
  );

  const position: Position = { local, cloud, held };
  const ended = held.length === 0 && local.done && (cloud.done || cloudError !== null);
  return {
    records: rows,
    next: ended ? null : position,
    through: ended ? null : shown.at(-1)!.at,
    resume: ended && !cloud.done ? position : null,
    cloud: cloudError === null ? asked : cloudInfo(cloudError),
  };
}

/** The held files with more of them, newest first. */
function merged(held: readonly Held[], more: readonly Held[]): Held[] {
  const ids = new Set(held.map((h) => h.id));
  return [...held, ...more.filter((h) => !ids.has(h.id))].sort((a, b) => b.at.localeCompare(a.at));
}

/** Whether a list that reached `a` stopped at a newer record than one that reached `b`. */
function isNewer(a: string | null, b: string | null): boolean {
  if (b === null) return false;
  return a === null || a > b;
}

function reached(
  before: Reached,
  records: ReadonlyArray<{ updated_at: string }>,
  token: string | null,
): Reached {
  return { token, at: records.at(-1)?.updated_at ?? before.at, done: token === null };
}

/** The cloud's records that this computer has never heard of, not even as deleted. */
async function unknownHere(records: readonly CloudRecord[]): Promise<CloudRecord[]> {
  const known = await knownHere(records.map((r) => r.id));
  return records.filter((r) => !known.has(r.id));
}

async function knownHere(ids: readonly string[]): Promise<Map<string, DriveRecord>> {
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += ID_BATCH) {
    batches.push(ids.slice(start, start + ID_BATCH));
  }
  const found = await Promise.all(batches.map(localRecordsByIds));
  return new Map(found.flat().map((r) => [r.id, r]));
}

/** A row that the page already shows, as far as a refresh compares it. */
export interface ShownRow {
  id: string;
  version?: number;
  updated_at?: string;
  known_here: boolean;
}

export interface Refresh {
  type?: string;
  /** The open page's own `next` and `through`. */
  next: Position | null;
  through: string | null;
  shown: ShownRow[];
  /** The files on screen, whose states get asked again whether or not they changed. */
  onScreen: string[];
}

export interface RefreshAnswer {
  /** Rows that are new, that changed, or that are on screen. */
  records: LibraryRow[];
  /** Files to drop from the page. */
  gone: string[];
  next: Position | null;
  cloud: CloudInfo;
}

/**
 * Bring an open page up to date, as far back as it reaches.
 *
 * This computer's list is read again over the whole reach, because a file that
 * arrives from another device can belong anywhere in it. The cloud's list is
 * read once, for its newest records: every cloud request takes one of few
 * places, and a file that only the cloud lists reaches this computer's list with
 * the next sync. The cloud gets asked only about new and changed files and the
 * ones on screen.
 */
export async function refreshPages({
  type,
  next,
  through,
  shown,
  onScreen,
}: Refresh): Promise<RefreshAnswer> {
  const onPage = (r: { updated_at: string }) => through === null || r.updated_at >= through;

  // Everything this computer's list has delivered so far, shown or held.
  const local: DriveRecord[] = [];
  const delivered = (r: { updated_at: string }) => onPage(r) || passed(next?.local, r);
  let token: string | null = null;
  do {
    const page = await listRecords(LIST_LIMIT, token, type);
    local.push(...page.records);
    token = page.nextCursor;
  } while (token !== null && delivered(local.at(-1)!));

  let cloudError: string | null = null;
  const listed = await listCloudRecords(null, type).catch((err: unknown) => {
    cloudError = err instanceof Error ? err.message : String(err);
    return null;
  });
  const cloudOnly = await unknownHere(listed?.records ?? []);
  const cloudListReaches = (r: ShownRow) =>
    listed !== null &&
    (listed.nextCursor === null || (r.updated_at ?? "") > listed.records.at(-1)!.updated_at);

  const now = new Map<string, { version: number; updated_at: string; here: boolean }>();
  for (const r of cloudOnly.filter(onPage)) now.set(r.id, { ...r, here: false });
  for (const r of local.filter(onPage)) now.set(r.id, { ...r, here: true });

  const before = new Map(shown.map((r) => [r.id, r]));
  const missing = shown.filter((r) => !now.has(r.id));
  const known = await knownHere(missing.map((r) => r.id));
  const gone = missing
    .filter((r) => {
      const record = known.get(r.id);
      if (record) return Boolean(record.deleted_at);
      return r.known_here || cloudListReaches(r);
    })
    .map((r) => r.id);

  const changed = [...now].filter(([id, r]) => {
    const old = before.get(id);
    return (
      !old ||
      old.version !== r.version ||
      old.updated_at !== r.updated_at ||
      old.known_here !== r.here
    );
  });
  const dropped = new Set(gone);
  const ask = new Set([
    ...changed.map(([id]) => id),
    ...missing.filter((r) => known.has(r.id)).map((r) => r.id),
    ...onScreen.filter((id) => before.has(id)),
  ]);
  const { rows, cloud } = await rowsFor(
    [...ask].filter((id) => !dropped.has(id)),
    new Map(cloudOnly.map((r) => [r.id, r])),
  );
  if (cloud.available) {
    // Both sides answered, so a file without a row exists on neither any more.
    const found = new Set(rows.map((r) => r.id));
    gone.push(...[...ask].filter((id) => !dropped.has(id) && !found.has(id)));
  }

  return {
    records: rows,
    gone,
    next: next && {
      ...next,
      held: merged(next.held, [
        ...local
          .filter((r) => !onPage(r) && passed(next.local, r))
          .map((r) => ({ id: r.id, at: r.updated_at })),
        ...cloudOnly
          .filter((r) => !onPage(r) && passed(next.cloud, r))
          .map((r) => ({ id: r.id, at: r.updated_at, cloud: r })),
      ]),
    },
    cloud: cloudError === null ? cloud : cloudInfo(cloudError),
  };
}

/** Whether a list has read past the place of a record, and so delivers it no more. */
function passed(reached: Reached | undefined, r: { updated_at: string }): boolean {
  if (!reached) return false;
  return reached.done || (reached.at !== null && r.updated_at >= reached.at);
}
