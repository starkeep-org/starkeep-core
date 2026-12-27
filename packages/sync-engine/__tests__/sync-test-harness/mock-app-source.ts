import {
  arrivingRowOf,
  collectSince,
  fieldHlcsToStore,
  mergeAppRows,
  mergeDigestBuckets,
  planNodeScans,
  requireKeyedWhere,
  rowToWireEntry,
  storedVersionOf,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
} from "@starkeep/storage-adapter";
import {
  compareHLC,
  deserializeHLC,
  FIELD_HLCS_COLUMN,
  serializeHLC,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import type {
  AppSyncableApplier,
  AppSyncableColumnInfo,
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  AppSyncableRowEntry,
  ScanCapableApplier,
} from "../../src/types.js";

// Mirror of `FILE_RECORDS_TABLE` from `@starkeep/common-data-api` and
// `sync-engine.ts` — kept in sync by hand because importing across the cycle
// isn't possible.
export const FILE_RECORDS_TABLE = "_starkeep_sync_records";

export interface MockAppRowStore {
  readonly applier: AppSyncableApplier & ScanCapableApplier;
  readonly namespaces: AppSyncableNamespaceStore;
  /**
   * Direct row access for assertions, keyed by `${appId}::${table}::${pk}`.
   *
   * Stored rows, not wire entries — see the note on `makeMockAppSource`. A
   * tombstoned row is still a row here, exactly as it is in SQL, so `.size`
   * counts everything the table holds.
   */
  readonly rows: Map<string, Record<string, unknown>>;
  /** Adds a table to the app, as a newer version of the app does. */
  readonly declareTable: (table: TableSpec) => void;
}

export interface TableSpec {
  readonly name: string;
  readonly pkColumns: readonly string[];
  /**
   * The table's columns, if a test cares what they are.
   *
   * A namespace registry row must carry columns — the real stores refuse one
   * that does not — so when a spec says nothing, the primary keys plus the sync
   * runtime's own three stand in. Nothing in this harness type-checks a value;
   * the field exists so the mock namespace is the same shape as a real one.
   */
  readonly columns?: readonly AppSyncableColumnInfo[];
  /** The table records the HLC of each field, and a peer's rows merge. */
  readonly fieldHlcs?: true;
  /** Columns that the table has and the namespace does not declare. */
  readonly undeclared?: readonly string[];
}

/** Columns the sync runtime owns on every app-syncable table. */
const SYNC_COLUMNS: readonly AppSyncableColumnInfo[] = [
  { name: "updated_at", type: "text", notNull: true, primaryKey: false },
  { name: "node_id", type: "text", notNull: true, primaryKey: false },
  { name: "deleted_at", type: "text", notNull: false, primaryKey: false },
];

function columnsFor(t: TableSpec): readonly AppSyncableColumnInfo[] {
  if (t.columns) return t.columns;
  return [
    ...t.pkColumns.map((name) => ({
      name,
      type: "text" as const,
      notNull: true,
      primaryKey: true,
    })),
    ...SYNC_COLUMNS,
  ];
}

/**
 * In-memory `AppSyncableApplier` + namespace store for tests.
 *
 * ## It stores rows, not entries
 *
 * A map of the incoming `AppSyncableRowEntry` values, handed back out of
 * `scanSince`, would be a different data model from the one every real applier
 * has. An entry-store cannot express a statement whose `WHERE` matches more
 * than one row, so the sync-engine suite could not observe an applier that
 * turns a single tombstone into a table-wide soft-delete. A scanned tombstone
 * would also come back as whatever entry was applied rather than being
 * *derived from the stored row*, so a missing `where` would never appear.
 *
 * So this models what the SQL appliers model: a table of column maps, with
 * `updated_at`/`deleted_at`/`node_id` columns, a peer's row merged or taken by
 * LWW, tombstones as rows, and wire entries derived on scan through the same
 * {@link rowToWireEntry} the real appliers use.
 *
 * It is still a mock — no SQL, no dialects, no OCC. What it must never be is
 * *differently behaved*: `app-syncable-conformance.test.ts` runs the shared contract from `@starkeep/storage-adapter/conformance` against
 * this implementation and against the real SQLite one, so a divergence on any
 * question a caller depends on fails the build.
 */
export function makeMockAppSource(appId: string, declared: readonly TableSpec[]): MockAppRowStore {
  const rows = new Map<string, Record<string, unknown>>();
  const tables = [...declared];
  const namespace = (): AppSyncableNamespace => ({
    appId,
    tables: tables.map((t) => ({
      name: t.name,
      pkColumns: [...t.pkColumns],
      columns: columnsFor(t),
      ...(t.fieldHlcs ? { fieldHlcs: true as const } : {}),
    })),
    filesEnabled: tables.some((t) => t.name === FILE_RECORDS_TABLE),
    tableNames: tables.map((t) => t.name),
  });
  const namespaces: AppSyncableNamespaceStore = {
    get: (id) => (id === appId ? namespace() : null),
    list: () => [namespace()],
  };

  function pkColumnsFor(table: string): readonly string[] {
    return tables.find((t) => t.name === table)?.pkColumns ?? [];
  }

  function keyFor(entryAppId: string, table: string, source: Record<string, unknown>): string {
    const pkColumns = pkColumnsFor(table);
    const pk =
      pkColumns.length === 0
        ? JSON.stringify(source)
        : pkColumns.map((c) => String(source[c])).join("/");
    return `${entryAppId}::${table}::${pk}`;
  }

  /** Rows of one table, in insertion order. */
  function tableRows(scanAppId: string, table: string): Record<string, unknown>[] {
    const prefix = `${scanAppId}::${table}::`;
    const out: Record<string, unknown>[] = [];
    for (const [key, row] of rows) {
      if (key.startsWith(prefix)) out.push(row);
    }
    return out;
  }

  function updatedAtOf(row: Record<string, unknown>): string {
    return String(row["updated_at"] ?? "");
  }

  /**
   * Rows an `UPDATE … WHERE` would match. The mock's whole reason for existing
   * in this shape: a `where` of `{}` matches *everything*, which is what makes
   * the keyless-statement cases meaningful rather than vacuous.
   */
  function matching(
    scanAppId: string,
    table: string,
    where: Record<string, unknown>,
  ): Record<string, unknown>[] {
    const cols = Object.keys(where);
    return tableRows(scanAppId, table).filter((row) => cols.every((c) => row[c] === where[c]));
  }

  const applier: AppSyncableApplier & ScanCapableApplier = {
    async apply(entry, conditions, merge) {
      const ns_ = namespaces.get(entry.appId);
      if (!ns_) throw new Error(`mock applier: app "${entry.appId}" not installed`);
      const info = ns_.tables.find((t) => t.name === entry.table);
      if (!info) {
        throw new Error(
          `mock applier: table "${entry.table}" not declared for app "${entry.appId}"`,
        );
      }

      const own = conditions !== undefined;
      // What this write stores beside the entry's row, where the table has the column.
      let hlcs: Record<string, unknown> = {};
      if (info.fieldHlcs) {
        const row = rows.get(keyFor(entry.appId, entry.table, { ...entry.where, ...entry.row }));
        const undeclared = tables.find((t) => t.name === entry.table)?.undeclared ?? [];
        const columns = [...info.columns.map((c) => c.name), ...undeclared];
        const live = row !== undefined && row["deleted_at"] === null;
        const { ifAbsent, ifUpdatedAt } = conditions ?? {};
        if (ifAbsent && live) return { changes: 0, skipped: "live" };
        if (ifUpdatedAt !== undefined && row?.["updated_at"] !== ifUpdatedAt) {
          return { changes: 0, skipped: "stale" };
        }
        hlcs = {
          [FIELD_HLCS_COLUMN]: fieldHlcsToStore(entry, info, {
            own,
            stored: { row, columns },
            columns,
          }),
        };
        const arriving = merge && !own ? arrivingRowOf(entry, info.pkColumns) : null;
        if (merge && arriving && row) {
          const context = { info, clock: merge.clock, table: entry.table };
          const result = mergeAppRows(storedVersionOf(row), arriving.version, context);
          if (result.outcome === "keep") return { changes: 0 };
          if (result.outcome === "merged") {
            Object.assign(row, result.changes, { [FIELD_HLCS_COLUMN]: result.fieldHlcs });
            return { changes: 1, timestamp: result.timestamp };
          }
        }
      }

      if (entry.op === "insert") {
        const incoming = { ...(entry.row ?? {}) };
        if (Object.keys(incoming).length === 0) return;
        Object.assign(incoming, hlcs);
        if (typeof incoming["updated_at"] !== "string") {
          // The SQL appliers would store NULL here and every scan, watermark
          // and digest reading the column would then misbehave in its own way.
          // Fail loudly instead — a fixture without `updated_at` is a bug.
          throw new Error(
            `mock applier: insert into ${entry.appId}.${entry.table} carries no serialized updated_at`,
          );
        }
        incoming["node_id"] = nodeIdOf(incoming["updated_at"], entry);
        const key = keyFor(entry.appId, entry.table, incoming);
        const existing = rows.get(key);
        // UPSERT … ON CONFLICT DO UPDATE WHERE excluded.updated_at > table.updated_at
        if (existing && updatedAtOf(existing) >= updatedAtOf(incoming)) return { changes: 0 };
        // Like a SQL row, a new one has a null in each column that nobody wrote.
        const undeclared = tables.find((t) => t.name === entry.table)?.undeclared ?? [];
        const empty = Object.fromEntries(undeclared.map((column) => [column, null]));
        rows.set(key, { ...(existing ?? empty), ...incoming });
        return { changes: 1 };
      }

      if (entry.op === "update") {
        const where = requireKeyedWhere(entry, "update", pkColumnsFor(entry.table));
        const patch = { ...(entry.row ?? {}) };
        if (Object.keys(patch).length === 0) return;
        Object.assign(patch, hlcs);
        if (patch["updated_at"]) {
          patch["node_id"] = nodeIdOf(patch["updated_at"], entry);
        }
        const incomingUpdatedAt = patch["updated_at"] as string | undefined;
        for (const row of matching(entry.appId, entry.table, where)) {
          if (incomingUpdatedAt && updatedAtOf(row) >= incomingUpdatedAt) continue;
          Object.assign(row, patch);
        }
        return;
      }

      const pkColumns = pkColumnsFor(entry.table);
      const where = requireKeyedWhere(entry, "delete", pkColumns);
      const ts = (entry.row?.["updated_at"] as string | undefined) ?? serializeHLC(entry.timestamp);
      const found = matching(entry.appId, entry.table, where);
      if (entry.row !== undefined && pkColumns.length > 0) {
        // A tombstone for a row this store never held still has to land, or the
        // two sides count different numbers of rows in the same bucket forever
        // — see `applyDelete` in the SQLite applier for what that costs. The
        // wire form carries the whole row, so there is nothing to invent.
        const materialized: Record<string, unknown> = {
          ...entry.row,
          updated_at: ts,
          deleted_at: entry.row["deleted_at"] ?? ts,
          ...hlcs,
        };
        if (pkColumns.every((c) => materialized[c] !== undefined)) {
          if (found[0] && updatedAtOf(found[0]) >= ts) return { changes: 0 };
          materialized["node_id"] = nodeIdOf(ts, entry);
          rows.set(keyFor(entry.appId, entry.table, materialized), {
            ...found[0],
            ...materialized,
          });
          return { changes: 1 };
        }
      }
      for (const row of found) {
        if (updatedAtOf(row) >= ts) continue;
        Object.assign(row, hlcs);
        row["deleted_at"] = ts;
        row["updated_at"] = ts;
        row["node_id"] = nodeIdOf(ts, entry);
      }
    },

    // Delta scan through the same `collectSince` the SQL appliers use, so the
    // fair-share split and the truncation marks cannot drift from theirs.
    async scanSince(scanAppId, table, peerWatermarks, limit) {
      if (!namespaces.get(scanAppId)?.tables.some((t) => t.name === table)) {
        return { rows: [], hasMore: false, truncated: {} };
      }
      const byNode = new Map<string, Record<string, unknown>[]>();
      for (const row of tableRows(scanAppId, table)) {
        const nodeId = String(row["node_id"]);
        const bucket = byNode.get(nodeId) ?? [];
        bucket.push(row);
        byNode.set(nodeId, bucket);
      }
      for (const bucket of byNode.values()) {
        bucket.sort((a, b) => updatedAtOf(a).localeCompare(updatedAtOf(b)));
      }

      // `this`, not the closure: both real appliers read their watermarks the
      // same way, and reaching it through `this` is what lets a test replace
      // that one method and see the round react. Outside the try below for the
      // same reason they put it there — a watermark read that failed must not
      // become a scan that found nothing.
      const scans = planNodeScans(await this.getNodeWatermarks(scanAppId, table), peerWatermarks);
      const page = await collectSince<Record<string, unknown>>(
        scans,
        limit,
        async (scan, remaining) => {
          const bucket = byNode.get(scan.nodeId) ?? [];
          const above =
            scan.since === null ? bucket : bucket.filter((r) => updatedAtOf(r) > scan.since!);
          // `limit + 1`, matching `buildScanSinceForNode` — the extra row is
          // how `collectSince` tells "that was everything" from "there is more".
          return above.slice(0, remaining + 1);
        },
        (row) => deserializeHLC(updatedAtOf(row)),
      );

      const pkColumns = pkColumnsFor(table);
      return {
        rows: page.rows
          .map((row) => rowToWireEntry(scanAppId, table, row, pkColumns, deserializeHLC))
          .filter((entry): entry is AppSyncableRowEntry => entry !== null),
        hasMore: page.hasMore,
        truncated: page.truncated,
      };
    },

    async *readRows(entries, wanted) {
      const found = entries.flatMap((pushed) => {
        const { appId: app, table } = pushed;
        const row = rows.get(keyFor(app, table, { ...pushed.where, ...pushed.row }));
        const stored = row && rowToWireEntry(app, table, row, pkColumnsFor(table), deserializeHLC);
        return stored && wanted(pushed, stored.timestamp) ? [{ pushed, stored }] : [];
      });
      yield* found;
    },

    async bucketDigest(scanAppId, table, prefixLength = DEFAULT_BUCKET_PREFIX_LENGTH) {
      const buckets: DigestBucket[] = [];
      for (const row of tableRows(scanAppId, table)) {
        buckets.push({
          nodeId: String(row["node_id"]),
          bucket: updatedAtOf(row).slice(0, prefixLength),
          count: 1,
        });
      }
      return mergeDigestBuckets(buckets);
    },

    async getNodeWatermarks(scanAppId, table) {
      const out: Record<string, HLCTimestamp> = {};
      for (const row of tableRows(scanAppId, table)) {
        const hlc = deserializeHLC(updatedAtOf(row));
        const existing = out[hlc.nodeId];
        if (!existing || compareHLC(hlc, existing) > 0) out[hlc.nodeId] = hlc;
      }
      return out;
    },
  };

  return { applier, namespaces, rows, declareTable: (table) => void tables.push(table) };
}

/** nodeId from a serialized-HLC `updated_at`, or the entry timestamp's. */
function nodeIdOf(updatedAt: unknown, entry: AppSyncableRowEntry): string {
  if (typeof updatedAt === "string") {
    try {
      return deserializeHLC(updatedAt).nodeId;
    } catch {
      // Not a serialized HLC — fall through to the entry timestamp.
    }
  }
  return entry.timestamp.nodeId;
}
