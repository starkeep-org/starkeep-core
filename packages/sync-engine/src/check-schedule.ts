/**
 * When a device compares its rows with the peer by itself, and which repairs
 * such a check may start.
 *
 * Every function here is pure. The engine reads the clock, stores the record and
 * runs the check.
 *
 * All times are the device's wall clock in milliseconds, because they outlive
 * the process. {@link atClock} keeps them usable after the clock went back. A
 * clock that jumped ahead costs one early check and at most one more repair of
 * each span.
 */
import { deserializeHLC } from "@starkeep/protocol-primitives";
import { totalRows, type DigestBucket } from "@starkeep/storage-adapter";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Raise by one in a release that fixes a defect which could have left a change
 * missing on a device or in the cloud.
 */
export const CHECK_REQUEST = 1;

/** How long a check waits before it repairs the same span again. "Check now" does not wait. */
export const REPAIR_AGAIN_MS = 30 * DAY_MS;

const INTERVAL_MS = 7 * DAY_MS;
/** The interval of a channel with more than {@link LARGE_CHANNEL_ROWS} rows. */
const LARGE_CHANNEL_INTERVAL_MS = 30 * DAY_MS;
const LARGE_CHANNEL_ROWS = 50_000;
/** Devices that update on one day spread their checks over this time. */
const SPREAD_MS = 20 * HOUR_MS;
/** A check that started a repair is followed by one that sees the result. */
const AFTER_REPAIR_MS = DAY_MS;
/**
 * Checks in a row that may meet changes on their way before the first pause. After
 * that, one check follows each pause.
 */
const MOVING_CHECKS = 5;
/** The first wait after a check that brought no result. It doubles each time. */
const PAUSE_MS = HOUR_MS;
const UNANSWERED_PAUSE_MAX_MS = DAY_MS;
/**
 * Shorter than a day, so that each check falls on another time of day. Otherwise
 * the checks of somebody who writes at the same hour each day could all meet it.
 */
const MOVING_PAUSE_MAX_MS = 20 * HOUR_MS;

/**
 * In a small channel, one repair can fill its page with every row. A loss on the
 * other side, or a second one, still has room.
 */
const BUDGET_PAGES_AT_LEAST = 2;

const DIFFERENCES_KEPT = 10;
/** Above this many repaired spans, one mark covers the whole channel. */
const SPANS_KEPT = 500;

/** `up` is towards the peer, `down` towards this device. */
export type Direction = "up" | "down";

/** Rows that got nowhere in one direction, as `RejectedRows` of the engine. */
export interface StoredStop {
  /** When the last separate tries were, oldest first. */
  readonly tries: readonly number[];
  readonly newest: string;
  readonly position?: string;
}

interface RepairedSpan {
  readonly at: number;
  readonly direction: Direction;
  readonly nodeId: string;
  readonly bucket: string;
  readonly scope?: string;
}

interface Difference {
  readonly at: number;
  readonly missingLocally: number;
  readonly missingAtPeer: number;
  /** Whether the next check found the rows again. Absent until that check. */
  readonly repaired?: boolean;
}

/** What one channel remembers of its checks. Holds no title and no content. */
export interface CheckRecord {
  /** When this record was written. */
  readonly savedAt: number;
  readonly dueAt: number;
  /** The highest {@link CHECK_REQUEST} that the schedule covers. */
  readonly request: number;
  /** Checks since the last one that judged which met changes on their way. */
  readonly moving: number;
  /** Checks in a row without an answer, with the one that runs. */
  readonly unanswered: number;
  readonly last?: {
    readonly at: number;
    readonly localRows: number;
    readonly peerRows: number;
    readonly missingLocally: number;
    readonly missingAtPeer: number;
  };
  /** Oldest first. */
  readonly differences: readonly Difference[];
  readonly repairs: readonly RepairedSpan[];
  /** Stands for the repair of every span. */
  readonly allRepairedAt?: number;
  /** What the repairs that nobody asked for send again, for their budget. */
  readonly spent: readonly { readonly at: number; readonly rows: number }[];
  /** Per direction and author. */
  readonly stops: Readonly<Record<Direction, Readonly<Record<string, StoredStop>>>>;
}

type Spans = Readonly<Record<Direction, readonly DigestBucket[]>>;

/** What a check found once nothing was on its way, and the spans that it repairs. */
export interface Judged {
  readonly localRows: number;
  readonly peerRows: number;
  readonly missing: Spans;
  readonly repaired: Spans;
  /** The rows that count against the budget. */
  readonly spent: number;
}

/** Which of the `missing` spans a check repairs. `held` has the counts of the side that sends. */
export type ChooseRepairs = (missing: Spans, held: Spans) => Pick<Judged, "repaired" | "spent">;

/** The choice of "Check now": every span, outside the budget. */
export const everyRepair: ChooseRepairs = (missing) => ({ repaired: missing, spent: 0 });

/** The record of a channel that never had a check. */
export function firstRecord(now: number, random: () => number): CheckRecord {
  return {
    savedAt: now,
    dueAt: now + random() * SPREAD_MS,
    request: CHECK_REQUEST,
    moving: 0,
    unanswered: 0,
    differences: [],
    repairs: [],
    spent: [],
    stops: { up: {}, down: {} },
  };
}

/**
 * The stored record, brought up to the present: an unreadable one counts as none,
 * and a new {@link CHECK_REQUEST} brings the next check forward.
 */
export function currentRecord(text: string | null, now: number, random: () => number): CheckRecord {
  const stored = parseRecord(text);
  if (!stored) return firstRecord(now, random);
  const record = atClock(stored, now);
  if (record.request >= CHECK_REQUEST) return record;
  return {
    ...record,
    request: CHECK_REQUEST,
    dueAt: Math.min(record.dueAt, now + random() * SPREAD_MS),
  };
}

export const isDue = (record: CheckRecord, now: number): boolean => now >= record.dueAt;

/**
 * The record while a check runs. It already says what holds if the check ends
 * without an answer, so a check that fails, or that ends with its process, needs
 * no further write.
 */
export function startCheck(record: CheckRecord, now: number): CheckRecord {
  return {
    ...record,
    unanswered: record.unanswered + 1,
    dueAt: now + pauseAfter(record.unanswered, UNANSWERED_PAUSE_MAX_MS),
  };
}

/**
 * The record after a check that met changes on their way. Each such check asks the
 * peer for all its counts, so the pauses grow for a device that never stops writing.
 */
export function afterMoving(record: CheckRecord, now: number): CheckRecord {
  const moving = record.moving + 1;
  const pauses = moving >= MOVING_CHECKS;
  return {
    ...record,
    unanswered: 0,
    moving,
    dueAt: pauses ? now + pauseAfter(moving - MOVING_CHECKS, MOVING_PAUSE_MAX_MS) : now,
  };
}

/** The wait after `before` earlier waits in a row. */
const pauseAfter = (before: number, max: number): number => Math.min(PAUSE_MS * 2 ** before, max);

/** The record after a check that judged. */
export function afterJudged(
  record: CheckRecord,
  now: number,
  { localRows, peerRows, missing, repaired, spent }: Judged,
  random: () => number,
): CheckRecord {
  const missingLocally = totalRows(missing.down);
  const missingAtPeer = totalRows(missing.up);
  const found = missingLocally + missingAtPeer > 0;
  const missingKeys = new Set([...spanKeys("up", missing.up), ...spanKeys("down", missing.down)]);
  const cameBack = ({ at }: Difference): boolean => {
    const spans = record.repairs.filter((span) => span.at === at);
    return spans.length > 0
      ? !spans.some((span) => missingKeys.has(spanKey(span.direction, span)))
      : !found;
  };

  const fresh = [...toRepaired("up", repaired.up, now), ...toRepaired("down", repaired.down, now)];
  const freshKeys = new Set(fresh.map((span) => spanKey(span.direction, span)));
  const repairs = [
    ...record.repairs.filter(
      (span) => isRecent(span.at, now) && !freshKeys.has(spanKey(span.direction, span)),
    ),
    ...fresh,
  ];
  const { allRepairedAt, ...rest } = record;
  const one = repairs.length > SPANS_KEPT;
  const allAt = one ? now : allRepairedAt;

  const large = Math.max(localRows, peerRows) > LARGE_CHANNEL_ROWS;
  const interval = large ? LARGE_CHANNEL_INTERVAL_MS : INTERVAL_MS;
  return {
    ...rest,
    moving: 0,
    unanswered: 0,
    dueAt: now + (fresh.length > 0 ? AFTER_REPAIR_MS : interval + random() * SPREAD_MS),
    last: { at: now, localRows, peerRows, missingLocally, missingAtPeer },
    differences: [
      ...record.differences.map((d) =>
        d.repaired === undefined ? { ...d, repaired: cameBack(d) } : d,
      ),
      ...(found ? [{ at: now, missingLocally, missingAtPeer }] : []),
    ].slice(-DIFFERENCES_KEPT),
    repairs: one ? [] : repairs,
    spent: [
      ...record.spent.filter(({ at }) => isRecent(at, now)),
      ...(spent > 0 ? [{ at: now, rows: spent }] : []),
    ],
    ...(allAt !== undefined && isRecent(allAt, now) ? { allRepairedAt: allAt } : {}),
  };
}

/** Which spans a check that nobody asked for may repair at `now`. */
export function repairsDue(
  record: CheckRecord,
  now: number,
): (direction: Direction, span: DigestBucket) => boolean {
  if (record.allRepairedAt !== undefined && isRecent(record.allRepairedAt, now)) return () => false;
  const recent = new Set(
    record.repairs
      .filter(({ at }) => isRecent(at, now))
      .map((span) => spanKey(span.direction, span)),
  );
  return (direction, span) => !recent.has(spanKey(direction, span));
}

/**
 * The repairs that a check may start by itself, one for each writer and direction.
 *
 * In any 30 days they send at most as many rows again as the channel holds, or
 * {@link BUDGET_PAGES_AT_LEAST} pages where that is more. The
 * largest goes first, and none starts while it does not fit. Otherwise small
 * repairs could use up the budget for good. An unused budget has room for each.
 *
 * A repair whose writer and direction the record still lists goes after the
 * others. Otherwise a repair that never helps would take every budget. Above
 * {@link SPANS_KEPT} spans the record lists none, so the largest goes first again.
 *
 * A round fills its page of `pageRows` with the rows after the last span, so
 * these count as well.
 */
export function repairsInBudget(record: CheckRecord, now: number, pageRows: number): ChooseRepairs {
  const isDueSpan = repairsDue(record, now);
  return (missing, held) => {
    const repairs = (["up", "down"] as const)
      .flatMap((direction) => {
        const spans = spansOfRepair(missing[direction], (span) => isDueSpan(direction, span));
        return [...new Set(spans.map(({ nodeId }) => nodeId))].map((author) => {
          const own = spans.filter(({ nodeId }) => nodeId === author);
          return {
            direction,
            spans: own,
            rows: rowsOfRepair(own, held[direction], pageRows),
            hadTurn: record.repairs.some((r) => r.direction === direction && r.nodeId === author),
          };
        });
      })
      .sort((a, b) => Number(a.hadTurn) - Number(b.hadTurn) || b.rows - a.rows);
    const budget = Math.max(
      totalRows(held.up),
      totalRows(held.down),
      BUDGET_PAGES_AT_LEAST * pageRows,
    );
    let spent = 0;
    const before = record.spent
      .filter(({ at }) => isRecent(at, now))
      .reduce((sum, { rows }) => sum + rows, 0);
    const repaired = { up: [] as DigestBucket[], down: [] as DigestBucket[] };
    for (const { direction, spans, rows } of repairs) {
      if (before + spent + rows > budget) break;
      spent += rows;
      repaired[direction].push(...spans);
    }
    return { repaired, spent };
  };
}

/** The most rows that the repair of these spans of one writer sends. */
function rowsOfRepair(
  spans: readonly DigestBucket[],
  held: readonly DigestBucket[],
  pageRows: number,
): number {
  const ends = spans.map(({ bucket }) => bucket).sort();
  const above = held.filter((b) => b.nodeId === spans[0]!.nodeId && b.bucket >= ends[0]!);
  const inside = above.filter(({ bucket }) => bucket <= ends.at(-1)!);
  return Math.min(totalRows(above), totalRows(inside) + pageRows);
}

/**
 * The spans that a repair of the spans `due` passes. A repair runs through all
 * rows of a writer between its first and its last span, so a damaged span between
 * two due ones is repaired as well, and has to count as repaired.
 */
export function spansOfRepair(
  missing: readonly DigestBucket[],
  due: (span: DigestBucket) => boolean,
): DigestBucket[] {
  const ends = new Map<string, { first: string; last: string }>();
  for (const span of missing) {
    if (!due(span)) continue;
    const { first, last } = ends.get(span.nodeId) ?? { first: span.bucket, last: span.bucket };
    ends.set(span.nodeId, {
      first: span.bucket < first ? span.bucket : first,
      last: span.bucket > last ? span.bucket : last,
    });
  }
  return missing.filter(({ nodeId, bucket }) => {
    const range = ends.get(nodeId);
    return range !== undefined && bucket >= range.first && bucket <= range.last;
  });
}

const isRecent = (at: number, now: number): boolean => now - at < REPAIR_AGAIN_MS;

const spanKey = (direction: Direction, span: Pick<DigestBucket, "nodeId" | "bucket" | "scope">) =>
  JSON.stringify([direction, span.nodeId, span.bucket, span.scope ?? ""]);

const spanKeys = (direction: Direction, spans: readonly DigestBucket[]) =>
  spans.map((span) => spanKey(direction, span));

const toRepaired = (
  direction: Direction,
  spans: readonly DigestBucket[],
  at: number,
): RepairedSpan[] =>
  spans.map(({ nodeId, bucket, scope }) => ({
    at,
    direction,
    nodeId,
    bucket,
    ...(scope === undefined ? {} : { scope }),
  }));

/**
 * The record with its times moved to a clock that went back since the last write.
 * The time in between counts as none. Otherwise a check that was planned while
 * the clock ran a year ahead would wait for a year.
 */
function atClock(record: CheckRecord, now: number): CheckRecord {
  const ahead = record.savedAt - now;
  if (ahead <= 0) return record;
  const moved = <T extends { readonly at: number }>(entry: T): T => ({
    ...entry,
    at: entry.at - ahead,
  });
  const movedStops = (stops: Readonly<Record<string, StoredStop>>) =>
    Object.fromEntries(
      Object.entries(stops).map(([author, stop]) => [
        author,
        { ...stop, tries: stop.tries.map((at) => at - ahead) },
      ]),
    );
  return {
    ...record,
    savedAt: now,
    dueAt: record.dueAt - ahead,
    ...(record.last ? { last: moved(record.last) } : {}),
    differences: record.differences.map(moved),
    repairs: record.repairs.map(moved),
    spent: record.spent.map(moved),
    ...(record.allRepairedAt === undefined ? {} : { allRepairedAt: record.allRepairedAt - ahead }),
    stops: { up: movedStops(record.stops.up), down: movedStops(record.stops.down) },
  };
}

/** The stored record, or null when any part of it does not read as one. */
function parseRecord(text: string | null): CheckRecord | null {
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as CheckRecord;
    const { savedAt, dueAt, request, moving, unanswered, last, allRepairedAt } = record;
    const numbers = [
      ...[savedAt, dueAt, request, moving, unanswered, allRepairedAt ?? 0],
      ...(last
        ? [last.at, last.localRows, last.peerRows, last.missingLocally, last.missingAtPeer]
        : []),
      ...record.differences.flatMap((d) => [d.at, d.missingLocally, d.missingAtPeer]),
      ...record.repairs.map(({ at }) => at),
      ...record.spent.flatMap(({ at, rows }) => [at, rows]),
    ];
    const texts = record.repairs.flatMap((span) => [span.nodeId, span.bucket]);
    for (const direction of ["up", "down"] as const) {
      for (const stop of Object.values(record.stops[direction])) {
        numbers.push(...stop.tries);
        for (const at of [stop.newest, stop.position ?? stop.newest]) {
          const { wallTime, counter, nodeId } = deserializeHLC(at);
          numbers.push(wallTime, counter);
          texts.push(nodeId);
        }
      }
    }
    // No check plans the next one further ahead.
    const planned = dueAt - savedAt <= LARGE_CHANNEL_INTERVAL_MS + SPREAD_MS;
    return planned && numbers.every(Number.isFinite) && texts.every((t) => typeof t === "string")
      ? record
      : null;
  } catch {
    return null;
  }
}
