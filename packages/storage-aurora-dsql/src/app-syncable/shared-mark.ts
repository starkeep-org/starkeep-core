/**
 * What a computer has of a set, as text that only the cloud reads.
 *
 * One time for each container that ever wrote would grow for ever, and the
 * highest time alone would miss an entry whose transaction ended late. A mark
 * therefore holds, for each table, a floor below which the computer has every
 * entry, and the newest time of each container above the floor.
 */
import { FIRST_DATA_ID, deserializeHLC, serializeHLC } from "@starkeep/protocol-primitives";

export interface SharedMark {
  /** The floor: the computer has each entry up to this time. */
  readonly f: string;
  /** For each container with an entry above the floor, the newest time that the computer got. */
  readonly n: readonly string[];
  /** The ID of the data that the times are about. Missing for `FIRST_DATA_ID`. */
  readonly d?: string;
}

/**
 * What the computer has of a table whose data has this ID. A mark about other
 * data counts as none, so every entry comes.
 */
export function markOf(
  marks: ReadonlyMap<string, SharedMark>,
  table: string,
  data: string,
): SharedMark {
  const d = data === FIRST_DATA_ID ? {} : { d: data };
  const mark = marks.get(table);
  return mark && (mark.d ?? FIRST_DATA_ID) === data ? mark : { f: "", n: [], ...d };
}

/**
 * How far the floor lies behind the cloud's clock. An entry gets its time inside
 * its transaction, and the function of the data server ends after 30 seconds, so
 * no entry can still land below the floor. The rest is room for clocks that differ.
 */
const FLOOR_BEHIND_MS = 10 * 60 * 1000;

/** More containers than any ten minutes know. */
const MAX_CONTAINERS = 1000;

const isTime = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 200 &&
  /^[0-9a-f]{12}:[0-9a-f]{4,}:[^:]*$/.test(value);

export function serializeMark(tables: ReadonlyMap<string, SharedMark>): string {
  return JSON.stringify({ v: 1, tables: Object.fromEntries(tables) });
}

/** The marks by table. One that the cloud cannot have made counts as none, so the entries come again. */
export function parseMark(mark: unknown, now: number): Map<string, SharedMark> {
  if (typeof mark !== "string") return new Map();
  let parsed: { v?: unknown; tables?: unknown } | null;
  try {
    parsed = JSON.parse(mark) as typeof parsed;
  } catch {
    return new Map();
  }
  if (parsed?.v !== 1 || typeof parsed.tables !== "object" || parsed.tables === null) {
    return new Map();
  }
  return new Map(
    Object.entries(parsed.tables as Record<string, Partial<SharedMark> | null>).filter(
      (entry): entry is [string, SharedMark] => {
        const { f, n, d } = entry[1] ?? {};
        return (
          (d === undefined || (typeof d === "string" && d.length <= 100)) &&
          (f === "" || (isTime(f) && deserializeHLC(f).wallTime <= now)) &&
          Array.isArray(n) &&
          n.length <= MAX_CONTAINERS &&
          n.every(isTime)
        );
      },
    ),
  );
}

/**
 * The mark after an answer. `sent` holds the times of the entries of this
 * answer in their order, and `cut` says that the table holds more.
 */
export function nextMark(
  before: SharedMark,
  sent: readonly string[],
  cut: boolean,
  now: number,
): SharedMark {
  const newest = new Map([...before.n, ...sent].map((t) => [deserializeHLC(t).nodeId, t]));
  const behind = serializeHLC({
    wallTime: Math.max(0, now - FLOOR_BEHIND_MS),
    counter: 0,
    nodeId: "",
  });
  const last = sent.at(-1);
  // Entries above the last one of a cut answer are still to come.
  const reached = !cut ? behind : last === undefined ? before.f : last < behind ? last : behind;
  const f = reached > before.f ? reached : before.f;
  return { ...before, f, n: [...newest.values()].filter((t) => t > f) };
}
