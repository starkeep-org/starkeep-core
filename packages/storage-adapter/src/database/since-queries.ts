/**
 * Delta-scan SQL: "give me the rows this peer has not seen", built once for
 * both backends.
 *
 * ## Why this exists
 *
 * The sync outbound scan used to read the table in primary-key order and drop
 * rows the peer already had **in JavaScript, after they came back**. That makes
 * every round cost O(total rows) rather than O(rows still owed): a node that has
 * shipped 30k of 60k records still read 30k rows to find the next 100.
 *
 * The fix needs no new index. `(node_id, updated_at)` already exists on every
 * table this runs against, on both engines, because it backs the responder's
 * coverage-watermark query:
 *
 *   - `idx_common_data_records_node_watermark` / `idx_common_data_record_labels_node_watermark`
 *     (SQLite, `storage-sqlite/src/schema/bootstrap.ts`)
 *   - `idx_records_node_watermark` / `idx_record_labels_node_watermark`
 *     (DSQL, `admin-installer/src/dsql-schema-init.ts`)
 *   - `idx_<schema>_<table>_node_watermark` on every app-syncable table
 *     (`admin-installer/src/local/registry.ts` and `src/dsql-ddl.ts`)
 *
 * ## Why one query per node rather than one query for all of them
 *
 * A watermark is per author, so a delta is a union of per-author ranges. Those
 * could be one statement — an `OR` of `(node_id = ? AND updated_at > ?)` pairs,
 * or a `UNION ALL` of per-node limited subqueries — but both compile to
 * something a query planner may or may not turn back into clean index seeks,
 * and the `OR` form in particular can degrade to the full index scan this
 * module exists to avoid.
 *
 * A loop of single-node seeks cannot degrade. It costs one round trip per
 * author that actually has something to send, and the author count is a user's
 * device count — one to a handful, not a scaling dimension. For the most
 * safety-critical scan in the system, a shape that is obviously correct and
 * obviously indexed beats one that is fewer round trips and needs a query plan
 * to confirm.
 *
 * {@link planNodeScans} is what keeps that cheap: it compares each author's
 * local maximum against the peer's watermark first, so **steady state issues no
 * range queries at all** — one grouped index-only read, no rows owed, done.
 *
 * ## Ordering
 *
 * Rows come back grouped by author and ascending within each author. There is
 * deliberately no global ordering across authors: the sync engine buckets by
 * author and sorts within the bucket anyway, and the only place a global order
 * matters is the round's size cap, which sorts explicitly.
 *
 * ## What this module does *not* establish
 *
 * A globally-earliest prefix of one stream's rows is a contiguous prefix per
 * author **of that stream**. It is not a contiguous prefix of what the coverage
 * watermark covers, because that watermark spans every table on the channel —
 * records, labels, and each app-syncable table. Shipping a label whose HLC sits
 * above a record this scan was cut short of would lift the peer's watermark over
 * the record and lose it permanently.
 *
 * So this module reports how far it got ({@link SincePage.truncated}) and leaves
 * the decision to `sync-engine/src/round-cut.ts`, which is the one place that
 * knows about all the streams at once. Do not reintroduce a cut here.
 */

import type { CompiledQuery, Kysely } from "kysely";
import type { HLCTimestamp } from "@starkeep/protocol-primitives";
import { compareHLC, serializeHLC } from "@starkeep/protocol-primitives";
import { rowBytes } from "./app-syncable-rows.js";

/** The dynamic (schema-less) row type both adapters' compilers are built on. */
export type SinceDb = Record<string, Record<string, unknown>>;

/** One author's slice of a delta scan. */
export interface NodeScan {
  readonly nodeId: string;
  /**
   * Serialized-HLC exclusive lower bound, or null when the peer has never
   * reported anything from this author and therefore needs all of it.
   */
  readonly since: string | null;
}

/**
 * Work out which authors actually owe the peer something, cheaply.
 *
 * `localWatermarks` is this side's `MAX(updated_at)` per author — one grouped
 * read off the same index the seeks use. An author whose local maximum is
 * at-or-below what the peer reports has nothing to send, and is skipped without
 * touching the table.
 *
 * Sorted by nodeId so a scan is deterministic across calls. That matters less
 * than it looks — the caller re-sorts — but a scan that returns different
 * authors on identical inputs is miserable to debug.
 */
export function planNodeScans(
  localWatermarks: Record<string, HLCTimestamp>,
  peerWatermarks: Record<string, HLCTimestamp>,
): NodeScan[] {
  const scans: NodeScan[] = [];
  for (const nodeId of Object.keys(localWatermarks).sort()) {
    const localMax = localWatermarks[nodeId]!;
    const peerHlc = peerWatermarks[nodeId];
    // Nothing newer than what the peer already reports holding.
    if (peerHlc && compareHLC(localMax, peerHlc) <= 0) continue;
    scans.push({ nodeId, since: peerHlc ? serializeHLC(peerHlc) : null });
  }
  return scans;
}

/**
 * Per-author `MAX(updated_at)` over every row of `table`, tombstones included.
 * Within one author `updated_at` is fixed-width hex up to the nodeId suffix, so
 * the lexicographic maximum is the HLC maximum.
 *
 * Index-only on `(node_id, updated_at)`, but still a read of every index entry.
 * SQLite reads coverage this way. DSQL bills by rows read, so it keeps a
 * per-author watermark table instead (`storage-aurora-dsql/src/node-watermarks.ts`).
 */
export function buildNodeWatermarks(k: Kysely<SinceDb>, table: string): CompiledQuery {
  return k
    .selectFrom(table)
    .select(({ fn }) => ["node_id", fn.max("updated_at").as("max_updated_at")])
    .groupBy("node_id")
    .compile();
}

/**
 * One author's rows above `since`, oldest first, capped at `limit + 1`.
 *
 * The extra row is how the caller distinguishes "that was everything" from
 * "there is more owed", which drives both the round's `hasMore` and the loop
 * that decides whether to sync again.
 *
 * `updated_at` is a serialized HLC — fixed-width hex wall time, then counter,
 * then nodeId — so lexicographic order is HLC order and a plain string
 * comparison is a correct range bound.
 *
 * It is **not** unique within one author, which is the trap. A record carries
 * its own tick, but a batch of labels is stamped with a *single* `clock.now()`
 * shared by every row in it (`sdk.setLabels` and its siblings, up to 3,000 rows
 * per chunk), so a run of rows comparing exactly equal is the normal case here
 * rather than a collision. Ordering is therefore stable but the position within
 * a run is not, and nothing may treat "the last row I read" as a point the
 * author's history can be divided at. {@link collectSince} is what enforces
 * that.
 */
export function buildScanSinceForNode(
  k: Kysely<SinceDb>,
  table: string,
  scan: NodeScan,
  limit: number,
): CompiledQuery {
  return rowsAbove(k, table, scan)
    .selectAll()
    .limit(limit + 1)
    .compile();
}

/** One author's rows above `since`, oldest first. */
function rowsAbove(k: Kysely<SinceDb>, table: string, { nodeId, since }: NodeScan) {
  const rows = k.selectFrom(table).where("node_id", "=", nodeId).orderBy("updated_at", "asc");
  return since === null ? rows : rows.where("updated_at", ">", since);
}

/** The times and sizes of the rows that {@link buildScanSinceForNode} brings. */
export function buildMeasureSinceForNode(
  k: Kysely<SinceDb>,
  table: string,
  scan: NodeScan,
  limit: number,
): CompiledQuery {
  return rowsAbove(k, table, scan)
    .select(["updated_at", rowBytes(table)])
    .limit(limit + 1)
    .compile();
}

/**
 * One author's rows above `since` and up to `through`, a serialized HLC. A
 * range, so every row that shares the last time comes along.
 */
export function buildReadThroughForNode(
  k: Kysely<SinceDb>,
  table: string,
  scan: NodeScan,
  through: string,
): CompiledQuery {
  return rowsAbove(k, table, scan).selectAll().where("updated_at", "<=", through).compile();
}

/**
 * What one stream's delta scan returned, and — critically — how far it got.
 *
 * `truncated` is the load-bearing field. A coverage watermark is per author and
 * spans *every* table the channel carries, so a caller may only ship an item for
 * author N once it knows nothing older is still owed for N **in any stream**. A
 * stream that stopped early cannot promise that above the last row it returned,
 * and this is where it says so. See `sync-engine/src/round-cut.ts`, which turns
 * these marks into the ceiling every shipment is cut against.
 *
 * - absent entry → this stream enumerated that author completely; no ceiling.
 * - `HLCTimestamp` → complete only up to and including that row.
 * - `null` → the author was not read at all; nothing is safe to ship for it.
 *
 * "Complete up to and including that row" is a claim about a *timestamp*, not
 * about a row, because that is the only unit the receiver's watermark can
 * address. See {@link trimToHlcBoundary}.
 */
export interface SincePage<TRow> {
  readonly rows: TRow[];
  readonly hasMore: boolean;
  readonly truncated: Record<string, HLCTimestamp | null>;
}

/**
 * Cut a truncated page back to a point that is safe to name as a ceiling.
 *
 * A scan stops after N rows, but a ceiling names an HLC, and one author's HLC
 * can cover many rows. Report the last row read as the ceiling when the row
 * after it carries the *same* HLC and the claim is false in the way that loses
 * data permanently: the peer applies the rows it got, lifts its watermark to
 * that HLC, and `selectUnseen` asks for strictly more forever after. The rows
 * on the far side of the split are not deferred, they are unreachable.
 *
 * So this drops every trailing row sharing an HLC with `nextHlc` — the first
 * row the scan did *not* return — leaving a page whose last row ends a complete
 * run. Dropping them costs nothing: the peer's watermark never advances past
 * them, so the next round selects them again from the top.
 *
 * An empty result means the whole page is one timestamp and the caller has not
 * read all of it yet. There is no safe ceiling to report in that case and no
 * amount of trimming produces one — the caller has to widen its read until the
 * run ends, or the author never advances.
 */
export function trimToHlcBoundary<TRow>(
  kept: readonly TRow[],
  nextHlc: HLCTimestamp,
  hlcOf: (row: TRow) => HLCTimestamp,
): TRow[] {
  let end = kept.length;
  while (end > 0 && compareHLC(hlcOf(kept[end - 1]!), nextHlc) === 0) end -= 1;
  return kept.slice(0, end);
}

/**
 * Drive {@link planNodeScans} + {@link buildScanSinceForNode} across authors.
 *
 * ## The budget is split per author, not spent in author order
 *
 * The obvious loop — walk authors, spend the budget, stop when it runs out —
 * starves. Authors are visited in a fixed order, so an author that cannot drain
 * (one permanently failing blob is enough to hold a round's shipment back
 * forever) blocks every author sorted after it, permanently. It also makes the
 * common case worse: on a first sync the alphabetically-first device owns the
 * whole budget until it finishes.
 *
 * Each author therefore gets its own slice. The divisor is the number of authors
 * that actually owe something — {@link planNodeScans} has already discarded the
 * rest — so a lone author still gets the whole budget, and an author that drains
 * hands its share back on the next round automatically. That is what keeps the
 * fairness from costing throughput in the case that matters.
 *
 * Rows left behind are not an error and not a cursor: the peer's watermark has
 * not advanced past them, so the next round selects them again from the top.
 *
 * ## The share is a hint, the HLC boundary is not
 *
 * An author's slice can land in the middle of a run of rows sharing one HLC,
 * and a ceiling naming that HLC would be a false claim — see
 * {@link trimToHlcBoundary}. The page is therefore trimmed back to the end of
 * the previous run before its ceiling is reported.
 *
 * When trimming empties the page the entire slice was one timestamp, and no
 * ceiling can be named without reading further. Trimming again would return
 * nothing on every subsequent round too, so that author would never advance.
 * The read widens instead, doubling until the run ends, and the author's page
 * overruns its share by however much that costs. This is the same trade
 * `cutRound` makes when it ships an oversized first group: a timestamp bigger
 * than the budget has to move anyway, because the alternative is a channel that
 * stalls on it permanently.
 */
export async function collectSince<TRow>(
  scans: readonly NodeScan[],
  limit: number,
  runScan: (scan: NodeScan, remaining: number) => Promise<TRow[]>,
  hlcOf: (row: TRow) => HLCTimestamp,
): Promise<SincePage<TRow>> {
  if (scans.length === 0) return { rows: [], hasMore: false, truncated: {} };

  const truncated: Record<string, HLCTimestamp | null> = {};
  if (limit <= 0) {
    // Authors owe something and we are returning none of it, so nothing is
    // safe to ship for any of them. `null`, not "complete".
    for (const scan of scans) truncated[scan.nodeId] = null;
    return { rows: [], hasMore: true, truncated };
  }

  // At least one row per author, so an author is never silently skipped — the
  // whole point of splitting rather than spending in order.
  const share = Math.max(1, Math.ceil(limit / scans.length));

  const rows: TRow[] = [];
  let hasMore = false;
  for (const scan of scans) {
    // Widens only when the slice turns out to be one indivisible timestamp,
    // which is why the common path still issues exactly one query per author.
    for (let window = share; ; window *= 2) {
      const page = await runScan(scan, window);
      if (page.length <= window) {
        // Enumerated completely — no ceiling, and nothing owed for this author.
        rows.push(...page);
        break;
      }
      const kept = trimToHlcBoundary(page.slice(0, window), hlcOf(page[window]!), hlcOf);
      if (kept.length === 0) continue;
      rows.push(...kept);
      truncated[scan.nodeId] = hlcOf(kept[kept.length - 1]!);
      hasMore = true;
      break;
    }
  }
  return { rows, hasMore, truncated };
}

/** The time and the size of a stored row. */
export interface MeasuredRow {
  readonly at: HLCTimestamp;
  readonly bytes: number;
}

/** What {@link measureSince} found, with the ceilings of a {@link SincePage}. */
export interface MeasuredPage {
  readonly rows: MeasuredRow[];
  readonly truncated: Record<string, HLCTimestamp | null>;
}

/**
 * How many rows the first read of {@link measureSince} takes. The database
 * reads a row whole to measure it, so a read of the whole page could cost it
 * 60 MB for an answer of 3 MB.
 */
const FIRST_MEASURED_ROWS = 25;

/**
 * Measure what each author owes, oldest first, until its sizes reach `room` or
 * its share of `limit` is full. Each read takes twice as many rows as the one
 * before. `measure` answers one more row than asked when there is one.
 *
 * An author's ceiling is the last measured time. A read can stop between two
 * rows of one time, and the next one then skips the rest of them. The ceiling
 * holds all the same, because the rows are loaded as a range that includes its
 * last time ({@link buildReadThroughForNode}). Only the size of the skipped
 * rows is missing, so whoever loads the rows has to count them again.
 */
export async function measureSince(
  scans: readonly NodeScan[],
  limit: number,
  room: number,
  measure: (scan: NodeScan, window: number) => Promise<MeasuredRow[]>,
): Promise<MeasuredPage> {
  const rows: MeasuredRow[] = [];
  const truncated: Record<string, HLCTimestamp | null> = {};
  const share = Math.ceil(limit / scans.length);
  for (const { nodeId, since: from } of scans) {
    if (limit <= 0) {
      truncated[nodeId] = null;
      continue;
    }
    let since = from;
    let left = share;
    let bytes = 0;
    for (let step = FIRST_MEASURED_ROWS; ; step *= 2) {
      const window = Math.min(step, left);
      const found = await measure({ nodeId, since }, window);
      const page = found.slice(0, window);
      rows.push(...page);
      if (found.length <= window) break;
      const last = page[page.length - 1]!.at;
      left -= page.length;
      bytes += page.reduce((sum, row) => sum + row.bytes, 0);
      if (left <= 0 || bytes >= room) {
        truncated[nodeId] = last;
        break;
      }
      since = serializeHLC(last);
    }
  }
  return { rows, truncated };
}
