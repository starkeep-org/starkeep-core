/**
 * Random pages of labels reach the cloud, and a writer's mark never covers a
 * change of which the cloud holds only a part.
 *
 * The cloud stores label changes of several times in one transaction. Two
 * writers push random pages, with records between the labels and labels that
 * the database refuses. A transaction can meet a stop, a conflict, or the
 * database's limit of size, which Aurora DSQL checks at the commit. The test
 * reads the marks and the labels after every commit, because a device that
 * syncs at that moment never asks again for what a mark covers.
 *
 * A failure names the seed of its series.
 */
import { afterAll, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type DataRecord,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import { createInProcessSyncTransport } from "@starkeep/sync-engine";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { dropAllUserSchemas } from "../pglite-reset.js";

const pg = new PGlite();
afterAll(() => pg.close());

const SERIES = 15;
/** The most labels of one change. A smaller size limit cuts it into parts. */
const MOST_LABELS = 7;

/** The records and labels that a writer changed at one time. */
interface Change {
  at: HLCTimestamp;
  labels: RecordLabel[];
  records: DataRecord[];
}

function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
const placeOf = (l: { recordId: string; value: string }) => `${l.recordId} ${l.value}`;
const refused = (l: RecordLabel) => l.value.includes("\u0000");

async function series(seed: number): Promise<string[]> {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  const random = seeded(seed);
  const pick = (n: number) => Math.floor(random() * n);
  let now = 1_700_000_000_000;
  const clockOf = (nodeId: string) =>
    createHLCClock({ nodeId, wallClockFunction: () => (now += 10) });

  const refuses = pick(3) === 0;
  const changes = new Map<string, Change[]>();
  for (const writer of ["laptop", "phone"]) {
    const clock = clockOf(writer);
    const own: Change[] = [];
    for (let i = 0; i < 60; i += 1) {
      const at = clock.now();
      const values = new Set(Array.from({ length: 1 + pick(MOST_LABELS) }, () => pick(150)));
      const labels = [...values].map(
        (n): RecordLabel => ({
          recordId: `photo-${n % 3}` as StarkeepId,
          appId: "photos",
          key: "album",
          value: `v${n}${refuses && pick(20) === 0 ? "\u0000" : ""}`,
          recordType: `image/${n % 3}`,
          createdAt: at,
          updatedAt: at,
          nodeId: writer,
          deletedAt: pick(4) === 0 ? at : null,
        }),
      );
      const record = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: `sha256:${writer}-${i}`,
          objectStorageKey: "",
          mimeType: "image/jpeg",
          sizeBytes: 0,
        },
        clock,
      );
      const records = pick(15) === 0 ? [{ ...record, createdAt: at, updatedAt: at }] : [];
      own.push({ at, labels, records });
    }
    changes.set(writer, own);
  }

  const faults: string[] = [];
  const cloudLabels = async () => {
    const { rows } = await pg.query<{ record_id: string; value: string; updated_at: string }>(
      "select record_id, value, updated_at from common_data.record_labels",
    );
    return new Map(
      rows.map((l) => [placeOf({ recordId: l.record_id, value: l.value }), l.updated_at]),
    );
  };
  /** The highest time that the cloud claims to hold of each writer. */
  const cloudMarks = async () => {
    const { rows } = await pg.query<{ node_id: string; at: string }>(
      `select node_id, max(updated_at) as at from (
         select node_id, updated_at from common_data.node_watermarks_labels union all
         select node_id, updated_at from common_data.node_watermarks_records
       ) as marks group by node_id`,
    );
    return new Map(rows.map((m) => [m.node_id, m.at]));
  };
  /** Each label at or below its writer's mark is there, or a later one took its place. */
  const check = async (when: string) => {
    const labels = await cloudLabels();
    const marks = await cloudMarks();
    for (const [writer, own] of changes) {
      for (const { at, labels: changed } of own) {
        const time = serializeHLC(at);
        if (time > (marks.get(writer) ?? "")) break;
        const missing = changed.filter((l) => !refused(l) && (labels.get(placeOf(l)) ?? "") < time);
        if (missing.length > 0) {
          faults.push(`seed ${seed}, ${when}: ${missing.length} labels of ${time} are missing`);
        }
      }
    }
  };

  for (let round = 0; round < 40; round += 1) {
    const marks = await cloudMarks();
    const page = [...changes].flatMap(([writer, own]) => {
      const open = own.filter((c) => serializeHLC(c.at) > (marks.get(writer) ?? ""));
      return open.slice(0, pick(open.length + 1) + 1);
    });
    if (page.length === 0) break;
    // The first rounds meet a fault each, and the later ones store the rest.
    const fault = round < 6 ? (["stop", "conflict", "size"] as const)[pick(3)] : "none";
    let countdown = 1 + pick(3);
    const sizeLimit = 1 + pick(pick(2) === 0 ? MOST_LABELS : 100);
    let labelsIn = 0;
    const db = new AuroraDsqlDatabaseAdapter(
      { hostname: "pglite", region: "local" },
      {
        createClient: async () =>
          guardNodeWatermarks({
            async query(text, values) {
              if (text === "BEGIN") {
                labelsIn = 0;
                countdown -= 1;
                if (fault === "stop" && countdown === 0) throw failure("08006", "connection lost");
              }
              if (text === "COMMIT") {
                const conflicts = fault === "conflict" && countdown === 0;
                if (conflicts || (fault === "size" && labelsIn > sizeLimit)) {
                  await pg.query("ROLLBACK");
                  throw conflicts
                    ? failure("40001", "change conflicts with another transaction (OC000)")
                    : failure("54000", "transaction size limit 10mb exceeded");
                }
              }
              const result = await pg.query<Record<string, unknown>>(text, values as unknown[], {
                parsers: PG_RAW_PARSERS,
              });
              if (/^insert into "common_data"."record_labels"/.test(text)) {
                labelsIn += result.rows.length;
              }
              if (text === "COMMIT") await check(`round ${round} with ${fault}`);
              return { rows: result.rows };
            },
            async end() {},
          }),
      },
      "member",
    );
    await db.init();
    const responder = createInProcessSyncTransport({
      databaseAdapter: db,
      clock: clockOf("cloud"),
      objectStorage: new MockObjectStorageAdapter(),
      syncCommonRecords: true,
    });
    await responder
      .exchange({
        watermarks: {},
        limit: 1,
        labels: page.flatMap((c) => c.labels),
        records: page.flatMap((c) => c.records),
      })
      .catch((error: Error) => {
        if (!/connection lost|invalid byte sequence/.test(error.message)) throw error;
      });
  }

  // The latest change of each label won, whichever writer made it.
  const latest = new Map<string, string>();
  for (const l of [...changes.values()].flat().flatMap((c) => c.labels)) {
    const time = serializeHLC(l.updatedAt);
    if (!refused(l) && time > (latest.get(placeOf(l)) ?? "")) latest.set(placeOf(l), time);
  }
  const held = await cloudLabels();
  if (held.size !== latest.size || [...latest].some(([place, time]) => held.get(place) !== time)) {
    faults.push(`seed ${seed}: the cloud does not hold the latest labels`);
  }
  return faults;
}

it("covers no half change with a mark, after any transaction of a random page", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (let seed = 1; seed <= SERIES; seed += 1) expect(await series(seed)).toEqual([]);
}, 120_000);
