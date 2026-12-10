/**
 * The cloud's own bytes watermark for one sync channel, stored in that
 * channel's app schema.
 *
 * A bytes watermark says, per author, "every file this node wants, from rows
 * by that author up to here, is in its storage". The cloud reports its own on
 * every exchange, so a phone knows which uploads it still owes. Recomputing it
 * would mean checking every file an author ever wrote, so the cloud stores the
 * value and walks forward from it. See `@starkeep/sync-engine`,
 * `SyncExchangeResponse.responderByteWatermarks`.
 *
 * One table per channel, in the channel's own schema (`app_<appId>`), so the
 * per-app database roles that already confine each channel confine this too:
 * no app can move another channel's value. The installer creates it beside the
 * app's other reserved tables (`dsql-ddl.ts`). The Drive channel is installed
 * as an app and gets one the same way. Drive's alone is readable by every
 * app's role, so the cloud data server can tell on an app's request whether a
 * common-data file has reached S3 (`cloud-data-server/src/byte-presence.ts`).
 */

import { deserializeHLC, serializeHLC, type HLCTimestamp } from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "./types.js";
import { ownerScopedCompiler } from "./query-builder.js";
import { withOccRetry } from "./occ-retry.js";
import { BYTE_COVERAGE_TABLE } from "@starkeep/common-data-api";

export { BYTE_COVERAGE_TABLE };

/** The schema a channel's tables live in. */
export function appSchemaName(appId: string): string {
  return `app_${appId.replace(/-/g, "_")}`;
}

export interface DsqlByteCoverageStore {
  load(): Promise<Record<string, HLCTimestamp>>;
  save(watermarks: Record<string, HLCTimestamp>): Promise<void>;
}

/**
 * A store over `app_<appId>._starkeep_byte_coverage`.
 *
 * `load` lets a missing table throw. A channel installed before the table
 * existed then reports no bytes watermark, and requesters stop pushing until
 * the app is reinstalled — loudly, rather than walking every file from the
 * beginning on every exchange.
 *
 * `save` replaces the stored map, as the memory store does: it upserts every
 * entry and deletes the rows of authors absent from the map. The sync engine
 * clamps the stored value to the rows it still holds on every load, so an
 * absent author is one with no rows left to claim files for, and deleting its
 * row only lowers what the store says. Keeping it made every walk differ from
 * the stored value, so each exchange saved again: an author whose rows were
 * all superseded before the node watermark tables existed has no entry there,
 * and the clamp drops it on every load.
 */
export function createDsqlByteCoverageStore(
  client: DatabaseClient,
  appId: string,
  /** The user whose watermark this is: each user's library is covered apart. */
  ownerId: string,
): DsqlByteCoverageStore {
  const table = `${appSchemaName(appId)}.${BYTE_COVERAGE_TABLE}`;
  const qb = ownerScopedCompiler(ownerId);
  return {
    async load() {
      const compiled = qb.selectFrom(table).select(["node_id", "hlc"]).compile();
      const result = await client.query(compiled.sql, [...compiled.parameters]);
      const out: Record<string, HLCTimestamp> = {};
      for (const row of result.rows) {
        out[String(row["node_id"])] = deserializeHLC(String(row["hlc"]));
      }
      return out;
    },
    async save(watermarks) {
      const entries = Object.entries(watermarks);
      await withOccRetry("byteCoverage.save", async () => {
        if (entries.length > 0) {
          const upsert = qb
            .insertInto(table)
            .values(entries.map(([nodeId, hlc]) => ({ node_id: nodeId, hlc: serializeHLC(hlc) })))
            .onConflict((oc) =>
              oc.column("node_id").doUpdateSet((eb) => ({ hlc: eb.ref("excluded.hlc") })),
            )
            .compile();
          await client.query(upsert.sql, [...upsert.parameters]);
        }
        let absent = qb.deleteFrom(table);
        if (entries.length > 0) {
          absent = absent.where(
            "node_id",
            "not in",
            entries.map(([nodeId]) => nodeId),
          );
        }
        const compiled = absent.compile();
        await client.query(compiled.sql, [...compiled.parameters]);
      });
    },
  };
}
