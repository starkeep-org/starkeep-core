/**
 * The behaviour every `AppSyncableApplier` must have, as executable cases that
 * each implementation runs against itself.
 *
 * ## Why this exists
 *
 * There are three implementations of this contract — SQLite, Aurora DSQL, and
 * the in-memory mock the sync-engine tests run on — and they had drifted apart
 * in ways nothing could see. The mock stored *wire entries* in a map keyed by
 * primary key, one entry per key, which cannot express a `WHERE`-less statement
 * at all. So the sync-engine suite could exercise app-syncable rows in every
 * scenario it had and still never notice that the SQL appliers turned a single
 * tombstone into "soft-delete every row in the table", or that a failed scan
 * reported itself as a complete enumeration.
 *
 * A mock is allowed to be simpler than the thing it stands in for. It is not
 * allowed to be *differently behaved* on the questions its callers depend on,
 * and the only way to keep that true over time is to ask all three the same
 * questions.
 *
 * ## Why it is not written in a test framework
 *
 * This package is published. Importing `vitest` here would put a test runner in
 * the dependency graph of every consumer, so each case is a plain async
 * function that throws, and each package's test file wires them into whatever
 * `describe`/`it` it already uses:
 *
 * ```ts
 * for (const testCase of appSyncableApplierConformance) {
 *   it(testCase.name, () => testCase.run(makeHarness()));
 * }
 * ```
 *
 * ## What a harness has to provide
 *
 * The cases speak only in rows and primary keys, never in SQL or in storage
 * layout, so a harness is small: create the table, apply entries, and report
 * what is live. See {@link ConformanceHarness}.
 */

import {
  ENTRY_TOO_LARGE,
  createHLCClock,
  deserializeHLC,
  serializeHLC,
  type HLCClock,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import { mergeAppRows, type AppRowTable, type AppRowVersion } from "../database/app-row-merge.js";
import type { KeyedRowEntry, StoredAppRows } from "../database/app-syncable-rows.js";
import type { DigestBucket } from "../database/digest-queries.js";
import { OWN_ENTRY_MAX_BYTES, OWN_TEXT_MAX_BYTES } from "../database/own-entry-size.js";
import type { MeasuredPage } from "../database/since-queries.js";

/** The applier surface these cases exercise. */
export interface ConformanceApplier {
  apply(entry: KeyedRowEntry): Promise<void> | void;
  scanSince(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<{
    rows: KeyedRowEntry[];
    hasMore: boolean;
    truncated: Record<string, HLCTimestamp | null>;
  }>;
  /** See `ScanCapableApplier.measureSince`. A store has this and `readThrough`, or neither. */
  measureSince?(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
    room: number,
  ): Promise<MeasuredPage>;
  readThrough?(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    through: Record<string, HLCTimestamp>,
  ): Promise<KeyedRowEntry[]>;
  getNodeWatermarks(appId: string, table: string): Promise<Record<string, HLCTimestamp>>;
  bucketDigest(appId: string, table: string, prefixLength?: number): Promise<DigestBucket[]>;
}

/**
 * One implementation, ready to be asked questions.
 *
 * `liveIds` is the only read-back a case needs: every assertion below is about
 * which rows survive, which is the property a tombstone bug destroys and the one
 * a storage-shape difference must not change.
 */
export interface ConformanceHarness {
  readonly applier: ConformanceApplier;
  readonly appId: string;
  /** A table whose primary key is the single column `id`. */
  readonly table: string;
  /**
   * A second declared table whose primary key is `(tenant, id)`.
   *
   * A composite key is not an exotic configuration — it is what any table
   * scoped by owner, workspace or device looks like — and it is the one shape
   * where "name the row" can go *partly* right. `keyedWhereFor` returns null
   * rather than a partial `where` for exactly that reason, and until this table
   * existed no test reached the branch: a `where` naming one of two key columns
   * matches every row sharing that column's value, so a tombstone for one row
   * would retract a whole tenant.
   *
   * Its columns are `tenant`, `id`, `payload`, plus the three the protocol owns.
   */
  readonly compositeTable: string;
  /** Ids of rows that are present and not tombstoned, sorted ascending. */
  liveIds(): Promise<string[]>;
  /**
   * Make {@link table} exist but refuse to read.
   *
   * The contract distinguishes three answers and only two of them were ever
   * asked for: a table that is *absent* answers empty, a table that is *present*
   * answers its contents, and a table that is present and **will not read** must
   * throw. The third is what every "I could not count it" guard upstream is
   * waiting for, and no test could reach it because no real applier ever threw —
   * both SQL appliers used to swallow the error and return the empty value,
   * which is the wire value for "this table holds nothing".
   *
   * Implementation-specific by nature, so the harness supplies it. Dropping a
   * column the applier's own queries name is the usual way: the table still
   * exists, and every read of it fails.
   */
  breakReads(): Promise<void>;
  /** A second, independent instance of the same implementation — the "peer". */
  peer(): Promise<ConformanceHarness>;
}

export interface ConformanceCase {
  readonly name: string;
  run(harness: ConformanceHarness): Promise<void>;
}

// ---------------------------------------------------------------------------
// Assertions. Deliberately tiny — see the module note on not importing vitest.
// ---------------------------------------------------------------------------

function fail(message: string): never {
  throw new Error(`[app-syncable conformance] ${message}`);
}

function equalIds(actual: string[], expected: string[], what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`);
}

async function expectRejection(what: string, body: () => Promise<void> | void): Promise<void> {
  try {
    await body();
  } catch {
    return;
  }
  fail(`${what}: expected a rejection, but the statement was accepted`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AUTHOR = "conformance-node";

function hlc(wallTime: number, nodeId: string = AUTHOR): HLCTimestamp {
  return { wallTime, counter: 0, nodeId };
}

/**
 * The real serializer, not a lookalike.
 *
 * `updated_at` *is* the serialized HLC — the column every scan bound, every
 * bucket prefix and every LWW comparison reads as a string — so a fixture that
 * spelled it differently would be testing a format nothing else uses.
 */
const serialized = serializeHLC;

function insertEntry(
  h: ConformanceHarness,
  id: string,
  ts: HLCTimestamp,
  extra: Record<string, unknown> = {},
): KeyedRowEntry {
  return {
    timestamp: ts,
    appId: h.appId,
    table: h.table,
    op: "insert",
    row: {
      id,
      payload: `payload-${id}`,
      ...extra,
      updated_at: serialized(ts),
      deleted_at: null,
    },
  };
}

async function seed(
  h: ConformanceHarness,
  ids: readonly string[],
  startWallTime = 1,
): Promise<void> {
  for (const [index, id] of ids.entries()) {
    await h.applier.apply(insertEntry(h, id, hlc(startWallTime + index)));
  }
}

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

export const appSyncableApplierConformance: readonly ConformanceCase[] = [
  {
    name: "stores an inserted row and reports it live",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      equalIds(await h.liveIds(), ["r1", "r2", "r3"], "after three inserts");
    },
  },

  {
    name: "a local delete retracts only the row it names",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { id: "r2" },
      });
      equalIds(await h.liveIds(), ["r1", "r3"], "after deleting r2");
    },
  },

  {
    // The regression test for the tombstone that wiped the peer's table. The
    // scan is what puts a delete on the wire, so the scan is where the key has
    // to survive — an entry without one degrades to "every row older than this".
    name: "a scanned tombstone carries the row's primary key",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { id: "r2" },
      });

      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      const tombstone = page.rows.find((e) => e.op === "delete");
      if (!tombstone) fail("scan returned no tombstone for the deleted row");
      if (!tombstone.where || Object.keys(tombstone.where).length === 0) {
        fail("scanned tombstone carries no `where` — it would match every row");
      }
      if (tombstone.where["id"] !== "r2") {
        fail(`scanned tombstone names the wrong row: ${JSON.stringify(tombstone.where)}`);
      }
    },
  },

  {
    // The same defect seen from the receiving end, which is where it did its
    // damage. Everything a scan produces has to be safe to apply verbatim.
    name: "applying a scanned page reproduces the sender's rows exactly",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { id: "r2" },
      });

      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      const peer = await h.peer();
      // Oldest first, the order the sync engine applies a round in.
      const ordered = [...page.rows].sort((a, b) =>
        String(a.row?.["updated_at"] ?? "").localeCompare(String(b.row?.["updated_at"] ?? "")),
      );
      for (const entry of ordered) await peer.applier.apply(entry);

      equalIds(await peer.liveIds(), ["r1", "r3"], "peer after applying the page");
    },
  },

  {
    name: "refuses a delete that names no row",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      await expectRejection("keyless delete", () =>
        h.applier.apply({
          timestamp: hlc(10),
          appId: h.appId,
          table: h.table,
          op: "delete",
          row: { updated_at: serialized(hlc(10)) },
        }),
      );
      equalIds(await h.liveIds(), ["r1", "r2"], "after a refused keyless delete");
    },
  },

  {
    name: "refuses an update that names no row",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      await expectRejection("keyless update", () =>
        h.applier.apply({
          timestamp: hlc(10),
          appId: h.appId,
          table: h.table,
          op: "update",
          row: { payload: "clobbered", updated_at: serialized(hlc(10)) },
        }),
      );
      equalIds(await h.liveIds(), ["r1", "r2"], "after a refused keyless update");
    },
  },

  {
    // LWW is the whole conflict story, so a replayed or reordered entry has to
    // be inert. A applier that took the last write it *saw* rather than the
    // last write that *happened* would pass every happy-path sync test.
    name: "an insert older than the stored row does not overwrite it",
    async run(h) {
      await h.applier.apply(insertEntry(h, "r1", hlc(20), { payload: "new" }));
      await h.applier.apply(insertEntry(h, "r1", hlc(5), { payload: "old" }));
      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      const row = page.rows.find((e) => e.row?.["id"] === "r1");
      if (!row) fail("r1 vanished");
      if (row.row?.["payload"] !== "new") {
        fail(`older insert overwrote the newer row: ${String(row.row?.["payload"])}`);
      }
    },
  },

  {
    name: "an update older than the stored row does not overwrite it",
    async run(h) {
      await h.applier.apply(insertEntry(h, "r1", hlc(20), { payload: "new" }));
      await h.applier.apply({
        timestamp: hlc(5),
        appId: h.appId,
        table: h.table,
        op: "update",
        row: { payload: "old", updated_at: serialized(hlc(5)) },
        where: { id: "r1" },
      });
      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      const row = page.rows.find((e) => e.row?.["id"] === "r1");
      if (row?.row?.["payload"] !== "new") {
        fail(`older update overwrote the newer row: ${String(row?.row?.["payload"])}`);
      }
    },
  },

  {
    name: "a delete older than the stored row does not retract it",
    async run(h) {
      await h.applier.apply(insertEntry(h, "r1", hlc(20)));
      await h.applier.apply({
        timestamp: hlc(5),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(5)) },
        where: { id: "r1" },
      });
      equalIds(await h.liveIds(), ["r1"], "after a stale delete");
    },
  },

  {
    name: "skips rows the peer already reports holding",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      const page = await h.applier.scanSince(h.appId, h.table, { [AUTHOR]: hlc(2) }, 100);
      equalIds(
        page.rows.map((e) => String(e.row?.["id"])).sort(),
        ["r3"],
        "delta above the peer's watermark",
      );
    },
  },

  {
    // `truncated` is what `round-cut.ts` builds every shipment's ceiling from,
    // so "how far did you get" has to be answered by every implementation the
    // same way: absent means complete, a timestamp means complete only to there.
    name: "marks how far a truncated scan actually got",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      const page = await h.applier.scanSince(h.appId, h.table, {}, 2);
      if (page.rows.length !== 2) {
        fail(`expected the limit to bind at 2, got ${page.rows.length} rows`);
      }
      if (!page.hasMore) fail("a truncated scan must report hasMore");
      const mark = page.truncated[AUTHOR];
      if (mark === undefined) {
        fail("a truncated author must carry a ceiling, not be reported complete");
      }
      if (mark === null) fail("the author was read, so its ceiling is not null");
      if (mark.wallTime !== 2) {
        fail(`ceiling should be the last row returned (2), got ${mark.wallTime}`);
      }
    },
  },

  {
    // A ceiling names an HLC, and one author's HLC can cover many rows — a
    // batch of labels is stamped with a single `clock.now()`. Report a ceiling
    // inside such a run and the peer lifts its watermark to that exact value,
    // after which `selectUnseen`, which asks for strictly more, can never offer
    // the rest of the run again. Silent and permanent.
    name: "never reports a ceiling that splits one timestamp",
    async run(h) {
      // Four rows at wall time 5, then one above it. A limit that binds inside
      // the run of four may still name 5 as its ceiling, but only by widening
      // its read until it holds every row at 5 — naming 5 while holding fewer
      // is the split this case exists to catch.
      for (const id of ["r1", "r2", "r3", "r4"]) {
        await h.applier.apply(insertEntry(h, id, hlc(5)));
      }
      await h.applier.apply(insertEntry(h, "r5", hlc(9)));

      for (const limit of [1, 2, 3, 4]) {
        const page = await h.applier.scanSince(h.appId, h.table, {}, limit);
        const mark = page.truncated[AUTHOR];
        if (mark == null) continue; // complete enumeration imposes no ceiling
        if (mark.wallTime !== 5) continue; // a lower ceiling splits nothing here
        const atCeiling = page.rows.filter((e) => e.timestamp.wallTime === 5).length;
        if (atCeiling !== 4) {
          fail(
            `limit ${limit} named 5 as a ceiling but returned ${atCeiling} of the ` +
              `four rows at 5 — the rest become unreachable`,
          );
        }
      }
    },
  },

  {
    // The companion to the case above: refusing to split the run must not turn
    // into refusing to move. An author whose next timestamp is wider than the
    // whole budget still has to drain, so the scan overruns rather than
    // returning a page that can never grow.
    name: "still advances when one timestamp is wider than the limit",
    async run(h) {
      for (const id of ["r1", "r2", "r3", "r4"]) {
        await h.applier.apply(insertEntry(h, id, hlc(5)));
      }
      const page = await h.applier.scanSince(h.appId, h.table, {}, 2);
      if (page.rows.length === 0) {
        fail("a limit smaller than the run returned nothing, so the author can never advance");
      }
      const mark = page.truncated[AUTHOR];
      if (mark !== undefined && mark !== null && mark.wallTime === 5) {
        fail("the whole run was the author's history, so it is complete, not capped at 5");
      }
    },
  },

  {
    name: "claims no ceiling when it enumerated everything",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      if (Object.keys(page.truncated).length !== 0) {
        fail(`a complete scan must impose no ceiling: ${JSON.stringify(page.truncated)}`);
      }
      if (page.hasMore) fail("a complete scan must not report hasMore");
    },
  },

  {
    // A zero budget means "I returned none of what you are owed", which is not
    // the same as "you are owed nothing" — and only the second is safe to ship
    // other streams against.
    name: "treats a zero budget as nothing-safe rather than nothing-owed",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      const page = await h.applier.scanSince(h.appId, h.table, {}, 0);
      if (page.rows.length !== 0) fail("a zero budget must return no rows");
      if (page.truncated[AUTHOR] !== null) {
        fail(
          `a zero budget must pin the author's ceiling to null, got ${JSON.stringify(
            page.truncated[AUTHOR],
          )}`,
        );
      }
      if (!page.hasMore) fail("a zero budget with rows owed must report hasMore");
    },
  },

  {
    // The caller decides from the sizes what it loads, so a row that the
    // measuring leaves out never travels, and nobody learns of it.
    name: "measures the rows that a scan brings, and reads them through a time",
    async run(h) {
      const { applier, appId, table } = h;
      if (!applier.measureSince || !applier.readThrough) return;
      // More rows than the first read measures, of two authors, one deleted.
      for (let i = 1; i <= 60; i += 1) {
        await applier.apply(insertEntry(h, `r${i}`, hlc(i, i % 3 === 0 ? "other" : AUTHOR)));
      }
      await applier.apply({
        timestamp: hlc(70),
        appId,
        table,
        op: "delete",
        row: { updated_at: serialized(hlc(70)) },
        where: { id: "r1" },
      });
      const from = { [AUTHOR]: hlc(5) };
      const scanned = await applier.scanSince(appId, table, from, 1_000);
      const measured = await applier.measureSince(appId, table, from, 1_000, 1_000_000);
      const same = (a: unknown, b: unknown, what: string) => {
        if (JSON.stringify(a) !== JSON.stringify(b)) fail(what);
      };
      same(
        measured.rows.map((r) => r.at),
        scanned.rows.map((r) => r.timestamp),
        "the measuring and the scan disagree about what waits",
      );
      same(measured.truncated, {}, "a whole measuring must impose no ceiling");
      if (!measured.rows.every((r) => r.bytes > 0)) fail("a measured row has no size");
      const through: Record<string, HLCTimestamp> = {
        [AUTHOR]: hlc(40),
        other: hlc(30, "other"),
      };
      same(
        await applier.readThrough(appId, table, from, through),
        scanned.rows.filter((r) => r.timestamp.wallTime <= through[r.timestamp.nodeId]!.wallTime),
        "the read brought other rows than the scan up to that time",
      );
    },
  },

  {
    name: "stops measuring at the limit or when the room is full, and names the last row",
    async run(h) {
      const { applier, appId, table } = h;
      if (!applier.measureSince) return;
      for (let i = 1; i <= 60; i += 1) await applier.apply(insertEntry(h, `r${i}`, hlc(i)));
      for (const [limit, room, last] of [
        [10, 1_000_000, 10],
        [40, 1_000_000, 40],
        [1_000, 1, 25],
      ] as const) {
        const { rows, truncated } = await applier.measureSince(appId, table, {}, limit, room);
        if (rows.length !== last) fail(`expected ${last} measured rows, got ${rows.length}`);
        if (truncated[AUTHOR]?.wallTime !== last) fail(`the ceiling is not the row ${last}`);
      }
      const none = await applier.measureSince(appId, table, {}, 0, 1_000_000);
      if (none.rows.length !== 0 || none.truncated[AUTHOR] !== null) {
        fail("a zero budget must measure nothing and pin the author's ceiling to null");
      }
    },
  },

  {
    // The first read ends between two rows of one time. The ceiling names that
    // time, so the rows behind the split have to come with it.
    name: "reads every row of a time that the measuring divided",
    async run(h) {
      const { applier, appId, table } = h;
      if (!applier.measureSince || !applier.readThrough) return;
      for (let i = 1; i <= 40; i += 1) await applier.apply(insertEntry(h, `r${i}`, hlc(5)));
      await applier.apply(insertEntry(h, "later", hlc(9)));
      const { truncated } = await applier.measureSince(appId, table, {}, 1_000, 1);
      const ceiling = truncated[AUTHOR];
      if (ceiling?.wallTime !== 5) fail("the first read did not stop at the shared time");
      const rows = await applier.readThrough(appId, table, {}, { [AUTHOR]: ceiling });
      if (rows.length !== 40) fail(`${rows.length} of the 40 rows of one time came`);
    },
  },

  {
    name: "reports per-author watermarks over stored rows, tombstones included",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      await h.applier.apply({
        timestamp: hlc(30),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(30)) },
        where: { id: "r1" },
      });
      const watermarks = await h.applier.getNodeWatermarks(h.appId, h.table);
      const mark = watermarks[AUTHOR];
      if (!mark) fail("no watermark reported for the only author");
      if (mark.wallTime !== 30) {
        fail(`watermark must include the tombstone (30), got ${mark.wallTime}`);
      }
    },
  },

  {
    name: "reports nothing for a table it does not know",
    async run(h) {
      const page = await h.applier.scanSince(h.appId, "no_such_table", {}, 100);
      if (page.rows.length !== 0) fail("an unknown table returned rows");
      if (Object.keys(page.truncated).length !== 0) {
        fail("an unknown table owes nothing, so it imposes no ceiling");
      }
      const watermarks = await h.applier.getNodeWatermarks(h.appId, "no_such_table");
      if (Object.keys(watermarks).length !== 0) {
        fail("an unknown table reported watermarks");
      }
      const digest = await h.applier.bucketDigest(h.appId, "no_such_table");
      if (digest.length !== 0) fail("an unknown table reported digest buckets");
    },
  },

  // -------------------------------------------------------------------------
  // bucketDigest — the whole of it was absent from this suite
  // -------------------------------------------------------------------------

  {
    // `verify()` compares these counts across two nodes and arms a repair off
    // the difference, so two implementations that bucket the same rows
    // differently would manufacture divergence between a phone and a laptop
    // holding identical data. Nothing checked that they agreed.
    name: "buckets rows by author and by updated_at prefix",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      const digest = await h.applier.bucketDigest(h.appId, h.table, 4);

      const total = digest.reduce((n, b) => n + b.count, 0);
      if (total !== 3) fail(`three rows must produce three counted rows, got ${total}`);
      if (digest.some((b) => b.nodeId !== AUTHOR)) {
        fail(`every bucket belongs to the only author: ${JSON.stringify(digest)}`);
      }
      for (const bucket of digest) {
        if (bucket.bucket.length !== 4) {
          fail(`bucket key must be the requested prefix width: "${bucket.bucket}"`);
        }
      }
    },
  },

  {
    // Two nodes counting at different widths compare buckets that mean
    // different things, which the engine refuses — but only if both sides
    // honour the width they were handed.
    name: "honours the prefix width it was given",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      for (const width of [2, 6, 10]) {
        const digest = await h.applier.bucketDigest(h.appId, h.table, width);
        for (const bucket of digest) {
          if (bucket.bucket.length !== width) {
            fail(`asked for width ${width}, got "${bucket.bucket}"`);
          }
        }
      }
    },
  },

  {
    /**
     * A tombstone is a row, and the digest counts rows.
     *
     * The alternative reading — a digest over *live* rows — is the one that
     * looks natural and breaks the comparison: a node that has applied a
     * deletion and one that has not would then report the same count, so the
     * one integrity check that can see a lost tombstone reports agreement. The
     * counts are an integrity comparison between two stores, not a user-facing
     * item count.
     */
    name: "counts tombstones, because a deletion is a row the peer must also hold",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      const before = (await h.applier.bucketDigest(h.appId, h.table, 4)).reduce(
        (n, b) => n + b.count,
        0,
      );
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { id: "r2" },
      });
      equalIds(await h.liveIds(), ["r1", "r3"], "after deleting r2");

      const after = (await h.applier.bucketDigest(h.appId, h.table, 4)).reduce(
        (n, b) => n + b.count,
        0,
      );
      if (after !== before) {
        fail(`a tombstone must not change the row count: ${before} → ${after}`);
      }
    },
  },

  {
    // The property the digest exists for, stated across two stores rather than
    // within one: identical contents ⇒ identical buckets. An implementation
    // that was self-consistent and disagreed with its peer would pass every
    // case above.
    name: "two stores holding the same rows produce the same buckets",
    async run(h) {
      await seed(h, ["r1", "r2", "r3"]);
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.table,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { id: "r2" },
      });

      const page = await h.applier.scanSince(h.appId, h.table, {}, 100);
      const peer = await h.peer();
      const ordered = [...page.rows].sort((a, b) =>
        String(a.row?.["updated_at"] ?? "").localeCompare(String(b.row?.["updated_at"] ?? "")),
      );
      for (const entry of ordered) await peer.applier.apply(entry);

      const key = (buckets: DigestBucket[]) =>
        JSON.stringify(
          buckets
            .map((b) => [b.nodeId, b.bucket, b.count])
            .sort((a, b) => String(a).localeCompare(String(b))),
        );
      const mine = key(await h.applier.bucketDigest(h.appId, h.table, 4));
      const theirs = key(await peer.applier.bucketDigest(peer.appId, peer.table, 4));
      if (mine !== theirs) {
        fail(`two stores with the same rows disagree:\n  ours   ${mine}\n  theirs ${theirs}`);
      }
    },
  },

  // -------------------------------------------------------------------------
  // "I could not read it" is not "there is nothing there"
  // -------------------------------------------------------------------------

  {
    /**
     * The distinction three separate guards upstream are waiting for, asserted
     * as a contract rather than per-engine.
     *
     * Both SQL appliers used to answer an unreadable table with the *empty*
     * value — `[]` from `bucketDigest`, `{}` from `getNodeWatermarks` — which is
     * the wire value for "this table holds nothing". So the engine's
     * `complete: false` and `supported: false` paths existed, were tested with
     * injected failures, and were unreachable on every production path, because
     * no real applier ever threw.
     *
     * `getNodeWatermarks` is the sharper of the two: `scanSince` plans its
     * authors from that map, so an unreadable table answering `{}` produced no
     * scans at all and the scan then reported "nothing owed, every author
     * complete" — silent loss under a watermark claiming coverage.
     */
    name: "throws rather than answering empty when a table it has will not read",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      await h.breakReads();

      await expectRejection("bucketDigest over an unreadable table", () =>
        h.applier.bucketDigest(h.appId, h.table, 4).then(() => undefined),
      );
      await expectRejection("getNodeWatermarks over an unreadable table", () =>
        h.applier.getNodeWatermarks(h.appId, h.table).then(() => undefined),
      );
    },
  },

  {
    // …and the absent table still answers empty, so the two cases have not
    // simply been collapsed into "throw on everything". Absent really does mean
    // nothing here, and a node that has not installed an app must not read as a
    // node whose storage is broken.
    name: "still answers empty for a table it does not have at all",
    async run(h) {
      await seed(h, ["r1", "r2"]);
      await h.breakReads();

      const digest = await h.applier.bucketDigest(h.appId, "no_such_table", 4);
      if (digest.length !== 0) fail("an absent table must answer with no buckets");
      const watermarks = await h.applier.getNodeWatermarks(h.appId, "no_such_table");
      if (Object.keys(watermarks).length !== 0) {
        fail("an absent table must answer with no watermarks");
      }
    },
  },

  // -------------------------------------------------------------------------
  // Composite primary keys
  // -------------------------------------------------------------------------

  {
    name: "stores and retracts one row of a composite-key table",
    async run(h) {
      const insert = (tenant: string, id: string, ts: HLCTimestamp): KeyedRowEntry => ({
        timestamp: ts,
        appId: h.appId,
        table: h.compositeTable,
        op: "insert",
        row: {
          tenant,
          id,
          payload: `${tenant}/${id}`,
          updated_at: serialized(ts),
          deleted_at: null,
        },
      });
      await h.applier.apply(insert("acme", "r1", hlc(1)));
      await h.applier.apply(insert("acme", "r2", hlc(2)));
      await h.applier.apply(insert("globex", "r1", hlc(3)));

      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.compositeTable,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { tenant: "acme", id: "r1" },
      });

      const page = await h.applier.scanSince(h.appId, h.compositeTable, {}, 100);
      const live = page.rows
        .filter((e) => e.op === "insert")
        .map((e) => `${String(e.row?.["tenant"])}/${String(e.row?.["id"])}`)
        .sort();
      // Only the named row went. `globex/r1` shares the `id` and `acme/r2`
      // shares the `tenant`, so either half of the key alone would have taken
      // one of them with it.
      equalIds(live, ["acme/r2", "globex/r1"], "live rows after a composite delete");
    },
  },

  {
    /**
     * The branch `keyedWhereFor` exists for, and the reason it returns null
     * rather than a partial `where`.
     *
     * A tombstone that names `tenant` but not `id` matches *every row of that
     * tenant* — quieter than the keyless tombstone that wiped a whole table, and
     * worse to diagnose, because the damage is bounded and looks like a
     * legitimate bulk delete. So a row that cannot name itself does not
     * propagate its retraction at all: the deletion stays local, which loses one
     * node's intent rather than another node's data.
     */
    name: "will not propagate a tombstone that can only name part of a composite key",
    async run(h) {
      const ts = hlc(1);
      await h.applier.apply({
        timestamp: ts,
        appId: h.appId,
        table: h.compositeTable,
        op: "insert",
        row: {
          tenant: "acme",
          id: "r1",
          payload: "p",
          updated_at: serialized(ts),
          deleted_at: null,
        },
      });
      await h.applier.apply({
        timestamp: hlc(2),
        appId: h.appId,
        table: h.compositeTable,
        op: "insert",
        row: {
          tenant: "acme",
          id: "r2",
          payload: "p",
          updated_at: serialized(hlc(2)),
          deleted_at: null,
        },
      });

      // A partial `where` is refused on the way *in* as well, for the same
      // reason: it names more rows than the one it came from.
      await expectRejection("a delete naming only part of a composite key", () =>
        h.applier.apply({
          timestamp: hlc(10),
          appId: h.appId,
          table: h.compositeTable,
          op: "delete",
          row: { updated_at: serialized(hlc(10)) },
          where: { tenant: "acme" },
        }),
      );

      const page = await h.applier.scanSince(h.appId, h.compositeTable, {}, 100);
      const live = page.rows.filter((e) => e.op === "insert");
      if (live.length !== 2) {
        fail(`a refused partial delete must leave both rows: got ${live.length}`);
      }
    },
  },

  {
    // A scanned tombstone from a composite table carries *both* columns, since
    // the receiving side applies it verbatim and a half-named row is what the
    // case above refuses.
    name: "a scanned composite tombstone names every key column",
    async run(h) {
      const ts = hlc(1);
      await h.applier.apply({
        timestamp: ts,
        appId: h.appId,
        table: h.compositeTable,
        op: "insert",
        row: {
          tenant: "acme",
          id: "r1",
          payload: "p",
          updated_at: serialized(ts),
          deleted_at: null,
        },
      });
      await h.applier.apply({
        timestamp: hlc(10),
        appId: h.appId,
        table: h.compositeTable,
        op: "delete",
        row: { updated_at: serialized(hlc(10)) },
        where: { tenant: "acme", id: "r1" },
      });

      const page = await h.applier.scanSince(h.appId, h.compositeTable, {}, 100);
      const tombstone = page.rows.find((e) => e.op === "delete");
      if (!tombstone) fail("scan returned no tombstone for the composite row");
      const where = tombstone.where ?? {};
      if (where["tenant"] !== "acme" || where["id"] !== "r1") {
        fail(`composite tombstone names ${JSON.stringify(where)}, not both columns`);
      }
    },
  },
];

// ---------------------------------------------------------------------------
// An app's own writes: counts, skip reasons and conditions
// ---------------------------------------------------------------------------

/** What an app's own write did. Mirrors `AppSyncableApplyOutcome`. */
export interface WriteConformanceOutcome {
  readonly changes: number;
  readonly skipped?: "live" | "deleted" | "missing" | "stale" | "superseded";
  readonly timestamp?: HLCTimestamp;
}

/** The applier surface the write cases exercise. */
export interface WriteConformanceApplier {
  apply(
    entry: KeyedRowEntry,
    conditions?: { readonly ifAbsent?: boolean; readonly ifUpdatedAt?: string },
    merge?: { readonly clock: HLCClock; readonly stored?: StoredAppRows },
  ): Promise<WriteConformanceOutcome | void> | WriteConformanceOutcome | void;
  readStored?(entries: readonly KeyedRowEntry[]): Promise<StoredAppRows>;
}

/**
 * One implementation, ready for the write cases. Only the SQL appliers run
 * these: an app's own writes never reach the sync-engine mock, so the mock has
 * nothing to agree with.
 */
export interface WriteConformanceHarness {
  readonly applier: WriteConformanceApplier;
  readonly appId: string;
  /** A table whose primary key is the single column `id`. */
  readonly table: string;
  /** A table whose primary key is `(tenant, id)`. */
  readonly compositeTable: string;
  /** The stored row for `id` in {@link table}, tombstones included. */
  readRow(id: string): Promise<
    | {
        readonly payload: unknown;
        readonly updated_at: unknown;
        readonly deleted_at: unknown;
      }
    | undefined
  >;
}

export interface WriteConformanceCase {
  readonly name: string;
  run(harness: WriteConformanceHarness): Promise<void>;
}

function expectOutcome(
  actual: WriteConformanceOutcome | void,
  expected: WriteConformanceOutcome,
  what: string,
): void {
  const a = JSON.stringify(actual ?? null);
  const e = JSON.stringify(expected);
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`);
}

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    fail(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function writeInsert(
  h: WriteConformanceHarness,
  id: string,
  ts: HLCTimestamp,
  payload = `payload-${id}`,
): KeyedRowEntry {
  return {
    timestamp: ts,
    appId: h.appId,
    table: h.table,
    op: "insert",
    row: { id, payload, updated_at: serialized(ts), deleted_at: null },
  };
}

function writeUpdate(
  h: WriteConformanceHarness,
  id: string,
  ts: HLCTimestamp,
  payload: string,
): KeyedRowEntry {
  return {
    timestamp: ts,
    appId: h.appId,
    table: h.table,
    op: "update",
    row: { payload, updated_at: serialized(ts) },
    where: { id },
  };
}

/** A delete as an app issues it: the key and nothing else. */
function writeDelete(h: WriteConformanceHarness, id: string, ts: HLCTimestamp): KeyedRowEntry {
  return { timestamp: ts, appId: h.appId, table: h.table, op: "delete", where: { id } };
}

/** A row written at 10 and deleted at 20. */
async function seedTombstone(h: WriteConformanceHarness, id: string): Promise<void> {
  await h.applier.apply(writeInsert(h, id, hlc(10)), {});
  await h.applier.apply(writeDelete(h, id, hlc(20)), {});
}

export const appSyncableWriteConformance: readonly WriteConformanceCase[] = [
  {
    name: "an ifAbsent insert writes a key no row holds",
    async run(h) {
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(10)), { ifAbsent: true });
      expectOutcome(outcome, { changes: 1 }, "insert of a new key");
      expectEqual((await h.readRow("r1"))?.payload, "payload-r1", "stored payload");
    },
  },
  {
    name: "an ifAbsent insert leaves a live row alone and says so",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10), "edited"), {});
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(20), "seed"), {
        ifAbsent: true,
      });
      expectOutcome(outcome, { changes: 0, skipped: "live" }, "insert over a live row");
      expectEqual((await h.readRow("r1"))?.payload, "edited", "payload after the skip");
    },
  },
  {
    // The case the option exists for: a reseed must not revive a row the user
    // deleted. Reads hide tombstones, so no read beforehand can tell the two
    // apart.
    name: "an ifAbsent insert leaves a deleted row deleted, with its stamp",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(30)), { ifAbsent: true });
      expectOutcome(outcome, { changes: 0, skipped: "deleted" }, "insert over a tombstone");
      const row = await h.readRow("r1");
      expectEqual(row?.deleted_at === null, false, "row still deleted");
      expectEqual(row?.updated_at, serialized(hlc(20)), "tombstone stamp");
    },
  },
  {
    name: "a plain insert still revives a deleted row",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(30)), {});
      expectOutcome(outcome, { changes: 1 }, "plain insert over a tombstone");
      expectEqual((await h.readRow("r1"))?.deleted_at, null, "row live again");
    },
  },
  {
    name: "an ifAbsent insert compares the whole composite key",
    async run(h) {
      const entry = (tenant: string, ts: HLCTimestamp): KeyedRowEntry => ({
        timestamp: ts,
        appId: h.appId,
        table: h.compositeTable,
        op: "insert",
        row: { tenant, id: "r1", payload: tenant, updated_at: serialized(ts), deleted_at: null },
      });
      expectOutcome(
        await h.applier.apply(entry("acme", hlc(10)), { ifAbsent: true }),
        { changes: 1 },
        "first tenant",
      );
      expectOutcome(
        await h.applier.apply(entry("globex", hlc(11)), { ifAbsent: true }),
        { changes: 1 },
        "second tenant, same id",
      );
      expectOutcome(
        await h.applier.apply(entry("acme", hlc(12)), { ifAbsent: true }),
        { changes: 0, skipped: "live" },
        "first tenant again",
      );
    },
  },
  {
    // The probe that explains a skipped write must read by the whole key. A
    // probe by `id` alone would find the other tenant's live row and answer
    // `superseded`.
    name: "an update or delete reports missing when only another tenant holds the id",
    async run(h) {
      await h.applier.apply(
        {
          timestamp: hlc(10),
          appId: h.appId,
          table: h.compositeTable,
          op: "insert",
          row: {
            tenant: "globex",
            id: "r1",
            payload: "globex",
            updated_at: serialized(hlc(10)),
            deleted_at: null,
          },
        },
        {},
      );
      const where = { tenant: "acme", id: "r1" };
      expectOutcome(
        await h.applier.apply(
          {
            timestamp: hlc(20),
            appId: h.appId,
            table: h.compositeTable,
            op: "update",
            row: { payload: "acme", updated_at: serialized(hlc(20)) },
            where,
          },
          {},
        ),
        { changes: 0, skipped: "missing" },
        "update of the other tenant's id",
      );
      expectOutcome(
        await h.applier.apply(
          { timestamp: hlc(30), appId: h.appId, table: h.compositeTable, op: "delete", where },
          {},
        ),
        { changes: 0, skipped: "missing" },
        "delete of the other tenant's id",
      );
    },
  },
  {
    name: "an ifAbsent insert without the whole key is refused",
    async run(h) {
      await expectRejection("ifAbsent insert naming one of two key columns", async () => {
        await h.applier.apply(
          {
            timestamp: hlc(10),
            appId: h.appId,
            table: h.compositeTable,
            op: "insert",
            row: { id: "r1", payload: "x", updated_at: serialized(hlc(10)), deleted_at: null },
          },
          { ifAbsent: true },
        );
      });
    },
  },
  {
    name: "an update counts the live row it patched",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(20), "patched"), {});
      expectOutcome(outcome, { changes: 1 }, "update of a live row");
      expectEqual((await h.readRow("r1"))?.payload, "patched", "stored payload");
    },
  },
  {
    name: "an update of a key no row holds reports missing",
    async run(h) {
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(20), "patched"), {});
      expectOutcome(outcome, { changes: 0, skipped: "missing" }, "update of a missing key");
      expectEqual(await h.readRow("r1"), undefined, "no row written");
    },
  },
  {
    // A patch that landed on the tombstone would write its values, bump the
    // stamp so that the deletion ships again, and report one change.
    name: "an update of a deleted row writes nothing and reports deleted",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(30), "patched"), {});
      expectOutcome(outcome, { changes: 0, skipped: "deleted" }, "update of a tombstone");
      const row = await h.readRow("r1");
      expectEqual(row?.payload, "payload-r1", "tombstone payload");
      expectEqual(row?.updated_at, serialized(hlc(20)), "tombstone stamp");
    },
  },
  {
    name: "an update with ifUpdatedAt applies while the stamp matches",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(20), "patched"), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      expectOutcome(outcome, { changes: 1 }, "update with a matching stamp");
    },
  },
  {
    name: "an update with a stale ifUpdatedAt writes nothing and reports stale",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      await h.applier.apply(writeUpdate(h, "r1", hlc(20), "first"), {});
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(30), "second"), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      expectOutcome(outcome, { changes: 0, skipped: "stale" }, "update with a stale stamp");
      expectEqual((await h.readRow("r1"))?.payload, "first", "payload kept");
    },
  },
  {
    name: "a delete counts the live row it deleted",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(20)), {});
      expectOutcome(outcome, { changes: 1 }, "delete of a live row");
    },
  },
  {
    name: "a delete of a deleted row writes nothing and keeps the tombstone's stamp",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(30)), {});
      expectOutcome(outcome, { changes: 0, skipped: "deleted" }, "delete of a tombstone");
      expectEqual((await h.readRow("r1"))?.updated_at, serialized(hlc(20)), "tombstone stamp");
    },
  },
  {
    name: "a delete of a key no row holds reports missing",
    async run(h) {
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(30)), {});
      expectOutcome(outcome, { changes: 0, skipped: "missing" }, "delete of a missing key");
    },
  },
  {
    name: "a delete with a stale ifUpdatedAt leaves the row live",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      await h.applier.apply(writeUpdate(h, "r1", hlc(20), "edited"), {});
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(30)), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      expectOutcome(outcome, { changes: 0, skipped: "stale" }, "delete with a stale stamp");
      expectEqual((await h.readRow("r1"))?.deleted_at, null, "row still live");
    },
  },
  {
    name: "a delete with ifUpdatedAt applies while the stamp matches",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(20)), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      expectOutcome(outcome, { changes: 1 }, "delete with a matching stamp");
      expectEqual((await h.readRow("r1"))?.deleted_at === null, false, "row deleted");
    },
  },
  {
    // A compare-and-set against a row deleted since the read has nothing left
    // to compare, so the caller hears that the row is gone.
    name: "an update with ifUpdatedAt of a deleted row reports deleted, not stale",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(30), "patched"), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      expectOutcome(outcome, { changes: 0, skipped: "deleted" }, "stamped update of a tombstone");
    },
  },
  {
    // A row synced from a surface whose clock runs ahead can outrank the next
    // local write. The write names no stamp, so the reason must not claim one.
    name: "a plain insert that loses LWW reports superseded",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(20), "newer"), {});
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(10), "older"), {});
      expectOutcome(outcome, { changes: 0, skipped: "superseded" }, "older plain insert");
      expectEqual((await h.readRow("r1"))?.payload, "newer", "payload kept");
    },
  },
  {
    // A plain insert revives a tombstone it outranks, so one that changed
    // nothing lost to a newer deletion. That is a lost LWW, not "deleted".
    name: "a plain insert that loses LWW to a newer tombstone reports superseded",
    async run(h) {
      await seedTombstone(h, "r1");
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(10)), {});
      expectOutcome(outcome, { changes: 0, skipped: "superseded" }, "older plain insert");
      const row = await h.readRow("r1");
      expectEqual(row?.deleted_at === null, false, "row still deleted");
      expectEqual(row?.updated_at, serialized(hlc(20)), "tombstone stamp");
    },
  },
  {
    name: "a plain update that loses LWW reports superseded",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(20), "newer"), {});
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(10), "older"), {});
      expectOutcome(outcome, { changes: 0, skipped: "superseded" }, "older plain update");
      expectEqual((await h.readRow("r1"))?.payload, "newer", "payload kept");
    },
  },
  {
    name: "a plain delete that loses LWW reports superseded and leaves the row live",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(20)), {});
      const outcome = await h.applier.apply(writeDelete(h, "r1", hlc(10)), {});
      expectOutcome(outcome, { changes: 0, skipped: "superseded" }, "older plain delete");
      expectEqual((await h.readRow("r1"))?.deleted_at, null, "row still live");
    },
  },
  {
    // The stamp check passed, so the row did not change since the read. The
    // write lost on its own stamp, which is not what `stale` reports.
    name: "an update with a matching ifUpdatedAt that loses LWW reports superseded",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(20), "newer"), {});
      const outcome = await h.applier.apply(writeUpdate(h, "r1", hlc(10), "older"), {
        ifUpdatedAt: serialized(hlc(20)),
      });
      expectOutcome(outcome, { changes: 0, skipped: "superseded" }, "older stamped update");
      expectEqual((await h.readRow("r1"))?.payload, "newer", "payload kept");
    },
  },
  {
    // Replays that change nothing are normal on the sync path, so the applier
    // spends no read on explaining them.
    name: "a sync write that changes nothing reports a count and no reason",
    async run(h) {
      await h.applier.apply(writeInsert(h, "r1", hlc(10)));
      const outcome = await h.applier.apply(writeInsert(h, "r1", hlc(10)));
      expectOutcome(outcome, { changes: 0 }, "replayed insert");
    },
  },
];

// ---------------------------------------------------------------------------
// The HLC of each field
// ---------------------------------------------------------------------------

/** One implementation, ready for the cases of the HLC of each field and of the merge. */
export interface FieldHlcsHarness {
  readonly applier: WriteConformanceApplier & Pick<ConformanceApplier, "scanSince">;
  readonly appId: string;
  /** A marked table: the key `id`, the fields `title` and `body`, and `FIELD_HLCS_COLUMN`. */
  readonly table: string;
  /** A marked table like {@link table} with one column more, `note`. {@link declare} names its fields. */
  readonly changingTable: string;
  /** Change which fields of {@link changingTable} the app declares, as an app's other version does. */
  declare(fields: readonly string[]): void;
  /** A table with the same fields and neither the column nor the mark. */
  readonly unmarkedTable: string;
  /** Every column of the stored row, deleted rows included. */
  storedRow(table: string, id: string): Promise<Record<string, unknown> | undefined>;
  /** Change a row of {@link table} as code from before the column does: the column stays as it is. */
  changeAsOlderCode(id: string, title: string, updatedAt: string): Promise<void>;
}

export interface FieldHlcsCase {
  readonly name: string;
  run(harness: FieldHlcsHarness): Promise<void>;
}

const FIELDS = ["title", "body", "deleted_at"] as const;
type FieldTimes = Record<(typeof FIELDS)[number], number | null>;

function ownInsert(h: FieldHlcsHarness, at: number, row: Record<string, unknown>): KeyedRowEntry {
  const ts = hlc(at);
  return {
    timestamp: ts,
    appId: h.appId,
    table: h.table,
    op: "insert",
    row: { id: "r1", ...row, updated_at: serialized(ts), deleted_at: null },
  };
}

function ownUpdate(h: FieldHlcsHarness, at: number, patch: Record<string, unknown>): KeyedRowEntry {
  const ts = hlc(at);
  return {
    timestamp: ts,
    appId: h.appId,
    table: h.table,
    op: "update",
    row: { ...patch, updated_at: serialized(ts) },
    where: { id: "r1" },
  };
}

function ownDelete(h: FieldHlcsHarness, at: number): KeyedRowEntry {
  return {
    timestamp: hlc(at),
    appId: h.appId,
    table: h.table,
    op: "delete",
    where: { id: "r1" },
  };
}

/** A row as a peer sends it. */
function arriving(
  h: FieldHlcsHarness,
  at: number,
  fieldHlcs?: string,
  row: Record<string, unknown> = {},
): KeyedRowEntry {
  const entry = ownInsert(h, at, { title: `title-${at}`, body: `body-${at}`, ...row });
  return fieldHlcs === undefined ? entry : { ...entry, fieldHlcs };
}

function hlcsValue(at: number, rest: number, fields: Record<string, number> = {}): string {
  return JSON.stringify({
    at: serialized(hlc(at)),
    rest: serialized(hlc(rest)),
    fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, serialized(hlc(v))])),
  });
}

/** Expect the row to be stored at `at`, and each field at its wall time; null for a field that no write named. */
async function expectFieldTimes(
  h: FieldHlcsHarness,
  at: number,
  expected: FieldTimes,
  what: string,
): Promise<void> {
  const row = await h.storedRow(h.table, "r1");
  expectEqual(row?.["updated_at"], serialized(hlc(at)), `${what}: updated_at`);
  const value = row?.["_starkeep_field_hlcs"] as string | null;
  const stored = value === null ? null : JSON.parse(value);
  if (stored) expectEqual(stored.at, serialized(hlc(at)), `${what}: the change it belongs to`);
  for (const field of FIELDS) {
    const time = expected[field];
    expectEqual(
      stored === null ? serialized(hlc(at)) : (stored.fields[field] ?? stored.rest),
      time === null ? "" : serialized(hlc(time)),
      `${what}: the HLC of ${field}`,
    );
  }
}

const WHOLE = { title: "t", body: "b" };

/** The wall time that a stored value gives a field, or null for a field that no write named. */
function timeOf(value: unknown, updatedAt: string, field: string): number | null {
  const stored = typeof value === "string" ? JSON.parse(value) : null;
  const time: string = stored === null ? updatedAt : (stored.fields[field] ?? stored.rest);
  return time === "" ? null : deserializeHLC(time).wallTime;
}

/** The registry's entry of a table with the key `id` and these fields. */
function tableOf(fields: readonly string[]): AppRowTable {
  const column = (name: string) => ({
    name,
    type: "text" as const,
    notNull: name === "id",
    primaryKey: name === "id",
  });
  return { pkColumns: ["id"], columns: ["id", ...fields].map(column) };
}

/** The row that a peer gets from the harness's changing table. */
async function sentVersion(h: FieldHlcsHarness): Promise<AppRowVersion> {
  const { rows } = await h.applier.scanSince(h.appId, h.changingTable, {}, 10);
  expectEqual(rows.length, 1, "rows sent");
  const row = rows[0]!.row!;
  return { row, updatedAt: String(row["updated_at"]), fieldHlcs: rows[0]!.fieldHlcs };
}

/**
 * A row whose fields all changed at 10, of an app that declares `note` no
 * longer. Answers a write to the row that checks the fields' times after it.
 */
async function rowWithDroppedNote(h: FieldHlcsHarness) {
  const write = async (
    entry: KeyedRowEntry,
    expected: Record<string, number | null>,
    from: "own" | "peer" = "own",
  ) => {
    await h.applier.apply({ ...entry, table: h.changingTable }, from === "own" ? {} : undefined);
    const row = await h.storedRow(h.changingTable, "r1");
    const at = entry.timestamp.wallTime;
    expectEqual(row?.["updated_at"], serialized(entry.timestamp), `the write at ${at}`);
    for (const [field, time] of Object.entries(expected)) {
      const stored = timeOf(row?.["_starkeep_field_hlcs"], serialized(entry.timestamp), field);
      expectEqual(stored, time, `the HLC of ${field} after the write at ${at}`);
    }
  };
  h.declare(["title", "body", "note"]);
  await write(ownInsert(h, 10, { ...WHOLE, note: "n" }), { title: 10, note: 10 });
  h.declare(["title", "body"]);
  return write;
}

export const appSyncableFieldHlcsConformance: readonly FieldHlcsCase[] = [
  {
    name: "a new row whose write names every field stores no HLCs",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      const row = await h.storedRow(h.table, "r1");
      expectEqual(row?.["_starkeep_field_hlcs"], null, "the stored value");
    },
  },
  {
    name: "a new row records that no write named a field yet",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, { title: "t" }), {});
      await expectFieldTimes(h, 10, { title: 10, body: null, deleted_at: 10 }, "a partial insert");
    },
  },
  {
    name: "an insert over a live row records the named fields and not the deletion",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownInsert(h, 20, { title: "t2" }), {});
      await expectFieldTimes(h, 20, { title: 20, body: 10, deleted_at: 10 }, "the second insert");
      expectEqual((await h.storedRow(h.table, "r1"))?.["body"], "b", "the field it left out");
    },
  },
  {
    name: "an insert that brings a deleted row back records the named fields and the deletion",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownDelete(h, 20), {});
      await h.applier.apply(ownInsert(h, 30, { title: "t2" }), {});
      await expectFieldTimes(h, 30, { title: 30, body: 10, deleted_at: 30 }, "the restore");
      expectEqual((await h.storedRow(h.table, "r1"))?.["deleted_at"], null, "the row is live");
    },
  },
  {
    name: "a patch records each named field, also one whose value stays the same",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { title: "t" }), {});
      await h.applier.apply(ownUpdate(h, 30, { body: "b2" }), {});
      await expectFieldTimes(h, 30, { title: 20, body: 30, deleted_at: 10 }, "two patches");
    },
  },
  {
    name: "a patch of the whole row that the app read says nothing about a deletion",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { ...WHOLE, deleted_at: null }), {});
      await expectFieldTimes(h, 20, { title: 20, body: 20, deleted_at: 10 }, "the patch");
    },
  },
  {
    name: "a delete records the deletion alone",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownDelete(h, 20), {});
      await expectFieldTimes(h, 20, { title: 10, body: 10, deleted_at: 20 }, "the delete");
    },
  },
  {
    name: "a write that changes nothing leaves the HLCs alone",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { title: "t2" }), {});
      await h.applier.apply(ownUpdate(h, 15, { body: "late" }), {});
      await h.applier.apply(ownUpdate(h, 30, { body: "stale" }), {
        ifUpdatedAt: serialized(hlc(10)),
      });
      await h.applier.apply(ownInsert(h, 40, WHOLE), { ifAbsent: true });
      await expectFieldTimes(h, 20, { title: 20, body: 10, deleted_at: 10 }, "three refusals");
    },
  },
  {
    name: "a write after older code changed the row counts every field at that change",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { title: "t2" }), {});
      await h.changeAsOlderCode("r1", "t3", serialized(hlc(30)));
      await h.applier.apply(ownUpdate(h, 40, { body: "b2" }), {});
      await expectFieldTimes(h, 40, { title: 30, body: 40, deleted_at: 30 }, "the next patch");
    },
  },
  {
    name: "an arriving row brings its HLCs, and the next peer gets them beside the row",
    async run(h) {
      const value = hlcsValue(20, 10, { title: 20 });
      await h.applier.apply(arriving(h, 20, value));
      await expectFieldTimes(h, 20, { title: 20, body: 10, deleted_at: 10 }, "the arriving row");
      const { rows } = await h.applier.scanSince(h.appId, h.table, {}, 10);
      expectEqual(rows.length, 1, "rows sent on");
      expectEqual(rows[0]!.fieldHlcs, value, "the value beside the row");
      expectEqual("_starkeep_field_hlcs" in rows[0]!.row!, false, "the value inside the row");
    },
  },
  {
    name: "an arriving row without HLCs, or with ones that do not fit it, counts as changed whole",
    async run(h) {
      const whole = (at: number) => ({ title: at, body: at, deleted_at: at });
      await h.applier.apply(ownInsert(h, 5, { title: "t" }), {});
      await h.applier.apply(arriving(h, 10));
      await expectFieldTimes(h, 10, whole(10), "no value");
      await h.applier.apply(arriving(h, 20, "{not json"));
      await expectFieldTimes(h, 20, whole(20), "an invalid value");
      await h.applier.apply(arriving(h, 30, hlcsValue(20, 10)));
      await expectFieldTimes(h, 30, whole(30), "the value of another change");
      await h.applier.apply(arriving(h, 40, hlcsValue(40, 10, { title: 50 })));
      await expectFieldTimes(h, 40, whole(40), "a field above the row");
    },
  },
  {
    name: "a value inside an arriving row is dropped",
    async run(h) {
      const inside = { _starkeep_field_hlcs: hlcsValue(20, 10) };
      await h.applier.apply(arriving(h, 20, undefined, inside));
      await expectFieldTimes(h, 20, { title: 20, body: 20, deleted_at: 20 }, "the arriving row");
      await h.applier.apply({ ...arriving(h, 30, undefined, inside), table: h.unmarkedTable });
      const row = await h.storedRow(h.unmarkedTable, "r1");
      expectEqual(row?.["title"], "title-30", "the row in the table without the column");
    },
  },
  {
    name: "a row with a value inside, from older code on an upgraded store, clears the HLCs held before",
    async run(h) {
      const whole = (at: number) => ({ title: at, body: at, deleted_at: at });
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { title: "t2" }), {});
      await expectFieldTimes(h, 20, { title: 20, body: 10, deleted_at: 10 }, "the held row");
      // The older code changed the row and left the value of the change before.
      const outdated = { _starkeep_field_hlcs: hlcsValue(20, 10, { title: 20 }) };
      await h.applier.apply(arriving(h, 30, undefined, outdated));
      await expectFieldTimes(h, 30, whole(30), "an outdated value");
      // It passes on a row that newer code wrote, with the value that fits it.
      const fitting = { _starkeep_field_hlcs: hlcsValue(40, 10, { title: 40 }) };
      await h.applier.apply(arriving(h, 40, undefined, fitting));
      await expectFieldTimes(h, 40, whole(40), "a value that fits");
      const deleted = arriving(h, 50, undefined, {
        ...outdated,
        deleted_at: serialized(hlc(50)),
      });
      await h.applier.apply({ ...deleted, op: "delete", where: { id: "r1" } });
      await expectFieldTimes(h, 50, whole(50), "a deletion");
      // The next own change starts from the arriving row, not from the outdated value.
      await h.applier.apply(ownInsert(h, 60, { title: "t6" }), {});
      await expectFieldTimes(h, 60, { title: 60, body: 50, deleted_at: 60 }, "the next change");
    },
  },
  {
    name: "a field that the app stopped declaring keeps its HLC through every write of the app",
    async run(h) {
      const write = await rowWithDroppedNote(h);
      await write(ownUpdate(h, 20, { title: "t2" }), { title: 20, note: 10 });
      await write(ownInsert(h, 30, WHOLE), { title: 30, note: 10, deleted_at: 10 });
      await write(ownDelete(h, 40), { title: 30, note: 10, deleted_at: 40 });
      await write(ownInsert(h, 50, WHOLE), { title: 50, note: 10, deleted_at: 50 });
      // A later version of the app declares the field again.
      h.declare(["title", "body", "note"]);
      await write(ownUpdate(h, 60, { body: "b6" }), { body: 60, note: 10 });
      await write(ownUpdate(h, 70, { note: "n7" }), { body: 60, note: 70 });
      h.declare(["title", "body"]);
      await write(ownUpdate(h, 80, { title: "t8" }), { title: 80, body: 60, note: 70 });
    },
  },
  {
    name: "an empty or outdated value counts a dropped field at the row's change, and later writes keep that",
    async run(h) {
      const write = await rowWithDroppedNote(h);
      await write(ownUpdate(h, 20, { title: "t2" }), { note: 10 });
      const arrived = arriving(h, 30, undefined, { note: "n3" });
      await write(arrived, { title: 30, note: 30 }, "peer");
      await write(ownInsert(h, 40, WHOLE), { title: 40, body: 40, note: 30 });
      const outdated = arriving(h, 50, hlcsValue(40, 10), { note: "n5" });
      await write(outdated, { title: 50, note: 50 }, "peer");
      await write(ownDelete(h, 60), { title: 50, note: 50, deleted_at: 60 });
    },
  },
  {
    name: "a merge keeps another device's edit of a field that this app stopped declaring",
    async run(h) {
      const write = await rowWithDroppedNote(h);
      const row = { id: "r1", ...WHOLE, note: "edited", deleted_at: null };
      const edited = {
        row: { ...row, updated_at: serialized(hlc(15)) },
        updatedAt: serialized(hlc(15)),
        fieldHlcs: hlcsValue(15, 10, { note: 15 }),
      };
      await write(ownInsert(h, 20, { title: "t2", body: "b2" }), { title: 20, body: 20 });
      const ours = await sentVersion(h);
      const clock = createHLCClock({ nodeId: "merger", wallClockFunction: () => 100 });
      const merge = (held: AppRowVersion, incoming: AppRowVersion, fields: readonly string[]) => {
        const context = { info: tableOf(fields), clock, table: "rows" };
        const merged = mergeAppRows(held, incoming, context);
        if (merged.outcome !== "merged") throw new Error(`expected a merge, got ${merged.outcome}`);
        const row = { ...held.row, ...merged.changes };
        expectEqual(row["title"], "t2", "the title that the app wrote");
        expectEqual(row["note"], "edited", "the note that the other device edited");
        return { row, updatedAt: serialized(merged.timestamp), fieldHlcs: merged.fieldHlcs };
      };
      merge(edited, ours, ["title", "body", "note"]);
      // The device whose app dropped the field merges too, and passes the edit on.
      const passedOn = merge(ours, edited, ["title", "body"]);
      expectEqual(timeOf(passedOn.fieldHlcs, passedOn.updatedAt, "note"), 15, "the note's HLC");
      const older = {
        row: { ...edited.row, note: "newest", updated_at: serialized(hlc(17)) },
        updatedAt: serialized(hlc(17)),
        fieldHlcs: hlcsValue(17, 10, { note: 17 }),
      };
      const again = mergeAppRows(older, passedOn, {
        info: tableOf(["title", "body", "note"]),
        clock,
        table: "rows",
      });
      if (again.outcome !== "merged") throw new Error(`expected a merge, got ${again.outcome}`);
      const last = { ...older.row, ...again.changes };
      expectEqual(last["note"], "newest", "a still later edit of the note");
    },
  },
  {
    name: "a new row says that no write named a field that its app stopped declaring",
    async run(h) {
      h.declare(["title", "body"]);
      await h.applier.apply({ ...ownInsert(h, 20, WHOLE), table: h.changingTable }, {});
      const ours = await sentVersion(h);
      expectEqual(timeOf(ours.fieldHlcs, ours.updatedAt, "note"), null, "the HLC of note");
      expectEqual(timeOf(ours.fieldHlcs, ours.updatedAt, "title"), 20, "the HLC of title");
      // Another device, whose app still declares the field, made a row with the same key before.
      const other = arriving(h, 10, undefined, { note: "theirs" });
      const theirs = { row: other.row!, updatedAt: serialized(hlc(10)), fieldHlcs: null };
      const clock = createHLCClock({ nodeId: "merger", wallClockFunction: () => 100 });
      for (const [held, incoming, fields] of [
        [theirs, ours, ["title", "body", "note"]],
        [ours, theirs, ["title", "body"]],
      ] as const) {
        const merged = mergeAppRows(held, incoming, {
          info: tableOf(fields),
          clock,
          table: "rows",
        });
        if (merged.outcome !== "merged") throw new Error(`expected a merge, got ${merged.outcome}`);
        const row = { ...held.row, ...merged.changes };
        expectEqual(row["note"], "theirs", "the other device's note");
        expectEqual(row["title"], "t", "the later title");
      }
    },
  },
  {
    name: "a deletion that arrives keeps its own time and its HLCs",
    async run(h) {
      const deletedAt = serialized(hlc(20));
      const live = arriving(h, 30, hlcsValue(30, 10, { title: 30, deleted_at: 20 }));
      await h.applier.apply({
        ...live,
        op: "delete",
        where: { id: "r1" },
        row: { ...live.row, deleted_at: deletedAt },
      });
      expectEqual((await h.storedRow(h.table, "r1"))?.["deleted_at"], deletedAt, "deleted_at");
      await expectFieldTimes(h, 30, { title: 30, body: 10, deleted_at: 20 }, "the deletion");
    },
  },
  {
    name: "a table without the mark takes every write and stores no HLCs",
    async run(h) {
      const there = (entry: KeyedRowEntry) => ({ ...entry, table: h.unmarkedTable });
      await h.applier.apply(there(ownInsert(h, 10, { title: "t" })), {});
      await h.applier.apply(there(ownUpdate(h, 20, { body: "b" })), {});
      await h.applier.apply(there(arriving(h, 30, hlcsValue(30, 10))));
      await h.applier.apply(there(ownDelete(h, 40)), {});
      const row = await h.storedRow(h.unmarkedTable, "r1");
      expectEqual(row?.["title"], "title-30", "the arriving title");
      expectEqual(row?.["deleted_at"], serialized(hlc(40)), "the deletion");
    },
  },
];

// ---------------------------------------------------------------------------
// The merge of a peer's row with the stored one, field by field
// ---------------------------------------------------------------------------

/**
 * Apply an entry as an exchange does: with this node's clock, and with the
 * stored rows read before, where the store reads them so. The clock stands
 * behind every row of these cases.
 */
async function applyMerging(
  h: FieldHlcsHarness,
  entry: KeyedRowEntry,
  between: () => Promise<unknown> = async () => {},
): Promise<WriteConformanceOutcome | void> {
  const clock = createHLCClock({ nodeId: "merger", wallClockFunction: () => 1 });
  const stored = await h.applier.readStored?.([entry]);
  await between();
  return h.applier.apply(entry, undefined, { clock, ...(stored ? { stored } : {}) });
}

/** The row of a peer that changed `patch` at `at`, on top of {@link WHOLE} at 10. */
function edited(h: FieldHlcsHarness, at: number, patch: Record<string, unknown>): KeyedRowEntry {
  const times = Object.fromEntries(Object.keys(patch).map((field) => [field, at]));
  const entry = arriving(h, at, hlcsValue(at, 10, times), WHOLE);
  return { ...entry, row: { ...entry.row, ...patch } };
}

/** The row of a peer that deleted it at `at`, on top of {@link WHOLE} at 10. */
function deletedBy(h: FieldHlcsHarness, at: number): KeyedRowEntry {
  const deletion = edited(h, at, { deleted_at: serialized(hlc(at)) });
  return { ...deletion, op: "delete", where: { id: "r1" } };
}

async function expectRow(
  h: FieldHlcsHarness,
  expected: Record<string, unknown>,
  what: string,
): Promise<Record<string, unknown>> {
  const row = await h.storedRow(h.table, "r1");
  for (const [field, value] of Object.entries(expected)) {
    expectEqual(row?.[field], value, `${what}: ${field}`);
  }
  return row!;
}

/** Expect the row to be a change of this node, above `above`, that the outcome and the next scan name too. */
async function expectMerged(
  h: FieldHlcsHarness,
  outcome: WriteConformanceOutcome | void,
  above: number,
): Promise<void> {
  const row = await expectRow(h, { node_id: "merger" }, "the merged row");
  const updatedAt = String(row["updated_at"]);
  if (!(updatedAt > serialized(hlc(above))))
    fail(`the merged row's change ${updatedAt} is too low`);
  if (!outcome?.timestamp) fail("a merge names the HLC of the row that it stored");
  expectEqual(serialized(outcome.timestamp), updatedAt, "the outcome's HLC");
  expectEqual(outcome.changes, 1, "the merge's count");
  const { rows } = await h.applier.scanSince(h.appId, h.table, {}, 10);
  expectEqual(rows.length, 1, "rows sent on");
  expectEqual(serialized(rows[0]!.timestamp), updatedAt, "the HLC sent on");
}

export const appSyncableMergeConformance: readonly FieldHlcsCase[] = [
  {
    name: "a merge stores a row or a deletion that no stored row meets, and says which field it lacks",
    async run(h) {
      for (const entry of [edited(h, 20, { title: "t2" }), deletedBy(h, 20)]) {
        const peer = { ...entry, table: entry.op === "delete" ? h.changingTable : h.table };
        expectOutcome(await applyMerging(h, peer), { changes: 1 }, `a new ${entry.op}`);
        const row = await h.storedRow(peer.table, "r1");
        expectEqual(row?.["updated_at"], serialized(hlc(20)), "its change");
        // The row says nothing about `note`, which only the second table has.
        const { fields, ...hlcs } = JSON.parse(entry.fieldHlcs!) as { fields: object };
        const unset = entry.op === "delete" ? { note: "" } : {};
        const expected = JSON.stringify({ ...hlcs, fields: { ...fields, ...unset } });
        expectEqual(row?.["_starkeep_field_hlcs"], expected, "its HLCs");
        expectEqual(row?.["deleted_at"], entry.row!["deleted_at"], "its deletion");
      }
    },
  },
  ...(["title", "body"] as const).map((first) => ({
    name: `a merge keeps two devices' edits of different fields, and settles, when the ${first} arrives first`,
    async run(h: FieldHlcsHarness) {
      const title = edited(h, 20, { title: "t2" });
      const body = edited(h, 30, { body: "b3" });
      const arrivals = first === "title" ? [title, body] : [body, title];
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await applyMerging(h, arrivals[0]!);
      await expectMerged(h, await applyMerging(h, arrivals[1]!), 30);
      const row = await expectRow(h, { title: "t2", body: "b3", deleted_at: null }, "both edits");
      const updatedAt = String(row["updated_at"]);
      const time = (field: string) => timeOf(row["_starkeep_field_hlcs"], updatedAt, field);
      expectEqual(time("title"), 20, "the title's HLC");
      expectEqual(time("body"), 30, "the body's HLC");
      expectEqual(time("deleted_at"), 10, "the deletion's HLC");
      for (const again of arrivals) {
        expectOutcome(await applyMerging(h, again), { changes: 0 }, "the same row again");
      }
      await expectRow(h, row, "after both arrived again");
    },
  })),
  {
    name: "a merge takes a later row that holds everything, and leaves its change as it is",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      const taken = await applyMerging(h, edited(h, 20, { title: "t2" }));
      expectOutcome(taken, { changes: 1 }, "a later row");
      await expectFieldTimes(h, 20, { title: 20, body: 10, deleted_at: 10 }, "the later row");
      // An older device names no field, so its row counts as changed whole.
      expectOutcome(await applyMerging(h, arriving(h, 30)), { changes: 1 }, "an older device");
      await expectFieldTimes(h, 30, { title: 30, body: 30, deleted_at: 30 }, "its row");
      expectOutcome(
        await applyMerging(h, edited(h, 25, { title: "late" })),
        { changes: 0 },
        "an earlier edit",
      );
      await expectRow(h, { title: "title-30", updated_at: serialized(hlc(30)) }, "the kept row");
    },
  },
  {
    name: "a merge raises the row's change when the peer holds less under a later one",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await h.applier.apply(ownUpdate(h, 20, { title: "t2" }), {});
      await expectMerged(h, await applyMerging(h, arriving(h, 40, hlcsValue(40, 10), WHOLE)), 40);
      await expectRow(h, { title: "t2", body: "b" }, "the stored edit");
    },
  },
  {
    name: "a merge combines newer fields that arrive under an earlier change of the row",
    async run(h) {
      await applyMerging(h, arriving(h, 40, hlcsValue(40, 10), WHOLE));
      await expectMerged(h, await applyMerging(h, edited(h, 20, { title: "t2" })), 40);
      await expectRow(h, { title: "t2", body: "b" }, "the peer's edit");
    },
  },
  {
    name: "a deletion holds against a later edit that had not heard of it, whichever arrives",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      await applyMerging(h, deletedBy(h, 20));
      await expectMerged(h, await applyMerging(h, edited(h, 30, { title: "t3" })), 30);
      await expectRow(h, { title: "t3", deleted_at: serialized(hlc(20)) }, "the edit came later");
      const { rows } = await h.applier.scanSince(h.appId, h.table, {}, 10);
      expectEqual(rows[0]!.op, "delete", "what the next peer gets");
      // A device that has heard of the deletion writes the row again.
      const restored = { title: "t5", body: "b5", deleted_at: null };
      expectOutcome(
        await applyMerging(h, edited(h, 1000, restored)),
        { changes: 1 },
        "the row written again",
      );
      await expectRow(h, restored, "the row written again");
      // The edit is here first, and the earlier deletion arrives.
      await h.applier.apply(ownUpdate(h, 1200, { title: "t7" }), {});
      await expectMerged(h, await applyMerging(h, deletedBy(h, 1100)), 1200);
      await expectRow(h, { title: "t7", deleted_at: serialized(hlc(1100)) }, "deleted before");
    },
  },
  {
    name: "a merge of a row that changed after it was read keeps that change too",
    async run(h) {
      await h.applier.apply(ownInsert(h, 10, WHOLE), {});
      const change = () => h.applier.apply(ownUpdate(h, 25, { body: "b2" }), {});
      const outcome = await applyMerging(h, edited(h, 30, { title: "t3" }), async () => change());
      await expectMerged(h, outcome, 30);
      await expectRow(h, { title: "t3", body: "b2" }, "both changes");
      const row = { ...ownInsert(h, 40, { title: "mine" }), table: h.changingTable };
      const partial = { ...edited(h, 50, { body: "theirs" }), table: h.changingTable };
      await applyMerging(h, partial, async () => h.applier.apply(row, {}));
      const both = await h.storedRow(h.changingTable, "r1");
      expectEqual(both?.["title"], "mine", "the title of the row that was new in between");
      expectEqual(both?.["body"], "theirs", "the peer's body");
    },
  },
  {
    name: "a table without the mark keeps the later whole row, also with a clock",
    async run(h) {
      const there = (entry: KeyedRowEntry) => ({ ...entry, table: h.unmarkedTable });
      await applyMerging(h, there(edited(h, 20, { title: "t2" })));
      expectOutcome(
        await applyMerging(h, there(edited(h, 30, { body: "b3" }))),
        { changes: 1 },
        "the later row",
      );
      const row = await h.storedRow(h.unmarkedTable, "r1");
      expectEqual(row?.["title"], "t", "the earlier edit is gone");
      expectEqual(row?.["updated_at"], serialized(hlc(30)), "the later row's change");
    },
  },
  {
    name: "a peer's row without a clock replaces the stored one when it is later",
    async run(h) {
      await h.applier.apply(edited(h, 20, { title: "t2" }));
      await h.applier.apply(edited(h, 30, { body: "b3" }));
      await expectRow(h, { title: "t", body: "b3", updated_at: serialized(hlc(30)) }, "the later");
    },
  },
];

// ---------------------------------------------------------------------------
// The size of an entry that an app saves
// ---------------------------------------------------------------------------

/** A case that runs for a table with the HLC of each field, and for one without. */
function sizeCase(
  name: string,
  run: (h: FieldHlcsHarness, table: string) => Promise<void>,
): FieldHlcsCase {
  return {
    name,
    async run(h) {
      for (const table of [h.table, h.unmarkedTable]) await run(h, table);
    },
  };
}

const own = async (h: FieldHlcsHarness, table: string, entry: KeyedRowEntry, conditions = {}) =>
  h.applier.apply({ ...entry, table }, conditions);

async function expectTooLarge(write: () => Promise<unknown>, what: string): Promise<void> {
  const error: unknown = await write().then(
    () => null,
    (thrown: unknown) => thrown,
  );
  if (error === null) fail(`${what}: the store took the write`);
  if ((error as { code?: unknown }).code !== ENTRY_TOO_LARGE) throw error;
}

async function expectTexts(
  h: FieldHlcsHarness,
  table: string,
  expected: { readonly title: string | null; readonly body: string | null },
  what: string,
): Promise<void> {
  const row = await h.storedRow(table, "r1");
  for (const field of ["title", "body"] as const) {
    // No message of a megabyte when a text differs.
    if (row?.[field] !== expected[field]) fail(`${what}: the stored ${field} differs`);
  }
}

const letters = (count: number) => "x".repeat(count);

export const appSyncableEntrySizeConformance: readonly FieldHlcsCase[] = [
  sizeCase(
    "a new entry with a text above 1 MB is refused, in bytes and not in letters",
    async (h, table) => {
      for (const title of [
        letters(OWN_TEXT_MAX_BYTES + 1),
        "é".repeat(OWN_TEXT_MAX_BYTES / 2 + 1),
      ]) {
        await expectTooLarge(() => own(h, table, ownInsert(h, 10, { title })), "a long text");
        expectEqual(await h.storedRow(table, "r1"), undefined, "the stored row");
      }
      const title = letters(OWN_TEXT_MAX_BYTES);
      await own(h, table, ownInsert(h, 20, { title, body: "b" }));
      await expectTexts(h, table, { title, body: "b" }, "a text at the limit");
    },
  ),
  sizeCase("the platform's columns count for the 2 MB of an entry", async (h, table) => {
    const title = letters(OWN_ENTRY_MAX_BYTES / 2);
    const both = { title, body: title };
    await expectTooLarge(() => own(h, table, ownInsert(h, 10, both)), "two full texts");
    const body = letters(OWN_ENTRY_MAX_BYTES / 2 - 1_000);
    await own(h, table, ownInsert(h, 20, { title, body }));
    await expectTexts(h, table, { title, body }, "an entry below the limit");
  }),
  sizeCase("a small change counts with everything that the entry holds", async (h, table) => {
    const title = letters(OWN_ENTRY_MAX_BYTES / 2);
    const body = letters(OWN_ENTRY_MAX_BYTES / 2 - 1_000);
    await own(h, table, ownInsert(h, 10, { title, body }));
    const more = body + letters(1_000);
    await expectTooLarge(() => own(h, table, ownUpdate(h, 20, { body: more })), "a change");
    await expectTooLarge(
      () => own(h, table, ownInsert(h, 30, { body: more })),
      "an insert over it",
    );
    await expectTexts(h, table, { title, body }, "the entry after two refusals");
    expectEqual((await h.storedRow(table, "r1"))?.["updated_at"], serialized(hlc(10)), "its time");
  }),
  sizeCase("an entry that takes more than a sync request holds is refused", async (h, table) => {
    const title = '"'.repeat(700_000);
    await expectTooLarge(() => own(h, table, ownInsert(h, 10, { title })), "quotation marks");
  }),
  sizeCase("a peer's entry lands at every size", async (h, table) => {
    const title = letters(3_000_000);
    await h.applier.apply({ ...ownInsert(h, 10, { title, body: "b" }), table });
    await expectTexts(h, table, { title, body: "b" }, "the peer's entry");
  }),
  sizeCase("an entry that is too large already can shrink in steps, and go", async (h, table) => {
    const title = letters(3_000_000);
    await h.applier.apply({ ...ownInsert(h, 10, { title, body: "b" }), table });
    await expectTooLarge(() => own(h, table, ownUpdate(h, 20, { body: "bb" })), "a longer body");
    const shorter = title.slice(1);
    await own(h, table, ownUpdate(h, 30, { title: shorter }));
    await expectTexts(h, table, { title: shorter, body: "b" }, "one letter less");
    await own(h, table, ownDelete(h, 40));
    expectEqual(
      (await h.storedRow(table, "r1"))?.["deleted_at"],
      serialized(hlc(40)),
      "deleted_at",
    );
    await own(h, table, ownInsert(h, 50, { title: "short" }));
    await own(h, table, ownUpdate(h, 60, { body: "bb" }));
    await expectTexts(h, table, { title: "short", body: "bb" }, "the short entry");
  }),
  sizeCase("a write that changes nothing keeps its answer at every size", async (h, table) => {
    const title = letters(OWN_TEXT_MAX_BYTES + 1);
    const missing = await own(h, table, ownUpdate(h, 10, { title }));
    expectOutcome(missing, { changes: 0, skipped: "missing" }, "a change of no row");
    await own(h, table, ownInsert(h, 20, WHOLE));
    const live = await own(h, table, ownInsert(h, 30, { title }), { ifAbsent: true });
    expectOutcome(live, { changes: 0, skipped: "live" }, "an insert over a live row");
  }),
];
