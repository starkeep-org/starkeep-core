/**
 * An app's long entries reach a device from a real cloud (STA-589), and leave a
 * device for a real cloud (STA-637):
 *
 * ```bash
 * export STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=<prefix>
 * export STARKEEP_RELEASED_PACKAGES=<folder with the packages of the last release>
 * pnpm --filter @starkeep/e2e-aws answer-size-steps before
 * pnpm --filter @starkeep/e2e-aws answer-size-steps after
 * pnpm --filter @starkeep/e2e-aws answer-size-steps units
 * pnpm --filter @starkeep/e2e-aws answer-size-steps send-before
 * pnpm --filter @starkeep/e2e-aws answer-size-steps send-after
 * ```
 *
 * The test cloud needs Probe. `before` runs against a cloud whose answers have
 * no limit in bytes, and `after` and `units` once the cloud alone has the limit.
 * The steps hold what no local test can:
 *
 * - The function refuses an answer above 6 MB, and a device of the last release
 *   gets its rows after the cloud's update alone (SYNC-1050, SYNC-1051,
 *   SYNC-1054).
 * - Texts of almost 1 MiB arrive whole, the largest that Aurora DSQL stores
 *   (SYNC-1050, SYNC-1052).
 * - The log names the seconds and the memory of each answer. The function has
 *   256 MB and 30 seconds.
 * - A check during the arrival names rows to download and none missing
 *   (SYNC-1053).
 * - EXPLAIN ANALYZE shows that the measuring uses the index of writer and time.
 * - CloudWatch names the units of an answer with one new row, before and
 *   after the cloud's update.
 *
 * `send-before` runs against a cloud without the limit as well, and `send-after`
 * against one with it. Neither needs the other or the phases above:
 *
 * - The function refuses a request above 6 MB of a device of the last release,
 *   and a device of this checkout sends the same rows, also to a cloud without
 *   the limit of answers (SYNC-1060, SYNC-1062).
 * - The log names the seconds and the memory of each request, and CloudWatch the
 *   units of an import.
 * - An entry that no request can carry holds back only the entries behind it,
 *   until it gets shorter (SYNC-1064). A check names it (SYNC-1063).
 *
 * Each device is the sync engine and the SQLite store of its release, in this
 * process. The member and the units of `before` are in `answer-size.json` in the
 * run state of the prefix. `after` stores its own rows, so a failed `after` runs
 * again without the cloud of `before`. It deletes the rows at its end, also when
 * a step fails.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { signedFetch, USER_TOKEN_HEADER } from "@starkeep/app-client";
import {
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  cloudAppTable,
  cloudAppTableName,
  createHLCClock,
  serializeHLC,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import { appTableObjectName } from "../../packages/admin-installer/src/cloud-app-tables.js";
import { buildMeasureSinceForNode } from "../../packages/storage-adapter/src/index.js";
import { ownerScopedCompiler } from "../../packages/storage-aurora-dsql/src/query-builder.js";
import {
  MAX_ANSWER_BYTES,
  MAX_REQUEST_BYTES,
  bytesInReply,
} from "../../packages/sync-engine/src/answer-size.js";
import type {
  SyncEngine,
  SyncExchangeRequest,
  SyncExchangeResponse,
} from "../../packages/sync-engine/src/index.js";
import { createMemorySyncStateStore } from "../../packages/sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import { cloudAppTokens } from "./cloud-app-session.js";
import { asAppRole, type Sql } from "./cloud-database.js";
import { REGION } from "./env.js";
import { memoryUsed, readLogMessages } from "./lambda-durations.js";
import { addAccount, onTestCloud } from "./library-view-steps.js";
import type { RunPaths, TestStackConfig } from "./run-state.js";
import { stackDatabase } from "./stack-database.js";

const REPOSITORY = resolve(fileURLToPath(import.meta.url), "../../..");
const APP = "probe";
const TABLE = "probe_notes";
const NOTES = cloudAppTable(APP, TABLE);
const MARKS = cloudAppTable(APP, "_starkeep_node_watermarks");

/** The most that the steps allow. */
const LONGEST_ANSWER_MS = 10_000;
/** The function stops after 30 seconds, and it stores each row of a push by itself. */
const LONGEST_PUSH_MS = 20_000;
const MOST_MEMORY_MB = 240;
const LONGEST_MEASURING_MS = 1_000;
/** 0.12 units more for each answer would cost 10 cents a month at 100,000 answers. */
const MOST_MORE_UNITS_PER_ANSWER = 0.02;
/** A transaction of Aurora DSQL changes at most 10 MB. */
const BYTES_AT_ONCE = 8_000_000;

/** What the steps need of a cloud, so that a local store can stand in for one. */
export interface Cloud {
  readonly sub: string;
  /** Sends one exchange of the app, and answers the status and the body. */
  exchange(body: string): Promise<{ status: number; text: string }>;
  /** Runs statements as the app's database role over one connection. */
  database<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
}

interface Answer {
  readonly status: number;
  /** When the request left, to find it in the function's log. */
  readonly at?: string;
  readonly ms: number;
  /** The bytes of the function's reply, which holds the answer as a text in JSON. */
  readonly bytes: number;
  readonly rows: number;
  /** The rows of the request, and their bytes as the function receives them. */
  readonly sent: number;
  readonly sentBytes: number;
}

interface Writer {
  readonly clock: HLCClock;
  readonly prefix: string;
}
export const writer = (nodeId: string): Writer => ({
  clock: createHLCClock({ nodeId }),
  prefix: nodeId,
});

/** Stores `count` notes of `text`, each with a time of its own, and raises the writer's mark. */
export async function plant(
  cloud: Cloud,
  { clock, prefix }: Writer,
  count: number,
  text: string,
): Promise<void> {
  const atOnce = Math.max(
    1,
    Math.min(1_000, Math.floor(BYTES_AT_ONCE / (Buffer.byteLength(text) + 200))),
  );
  await cloud.database(async (sql) => {
    for (let from = 0; from < count; from += atOnce) {
      const times = Array.from({ length: Math.min(atOnce, count - from) }, () => clock.now());
      const stamps = times.map(serializeHLC);
      const nodeId = times[0]!.nodeId;
      await sql("BEGIN");
      await sql(
        `INSERT INTO ${NOTES} (user_id, record_id, note, updated_at, node_id)
         SELECT $1, $2 || '-' || t.stamp, $3, t.stamp, $4
         FROM unnest($5::text[]) AS t(stamp)`,
        [cloud.sub, prefix, text, nodeId, stamps],
      );
      await sql(
        `INSERT INTO ${MARKS} (user_id, table_name, node_id, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, table_name, node_id) DO UPDATE SET updated_at = excluded.updated_at`,
        [cloud.sub, TABLE, nodeId, stamps.at(-1)],
      );
      await sql("COMMIT");
    }
  });
}

/** Deletes the member's notes and marks, in transactions within the database's limits. */
export async function clear(cloud: Cloud): Promise<void> {
  await cloud.database(async (sql) => {
    for (let gone = 1; gone > 0; ) {
      const rows = await sql(
        `DELETE FROM ${NOTES} WHERE user_id = $1 AND record_id IN (
           SELECT record_id FROM ${NOTES} WHERE user_id = $1 LIMIT 5)
         RETURNING record_id`,
        [cloud.sub],
      );
      gone = rows.length;
    }
    await sql(`DELETE FROM ${MARKS} WHERE user_id = $1`, [cloud.sub]);
  });
}

/** All tables of Probe, because a check compares nothing when the cloud knows a table more. */
const probeTables = () => {
  const manifest = readFileSync(
    join(REPOSITORY, "test-apps/probe/starkeep.manifest.json"),
    "utf-8",
  );
  return JSON.parse(manifest).infraRequirements.appSpecificSyncable;
};

/**
 * A computer of the member: the sync engine and the store of one release.
 * `packages` names the folder that holds the `@starkeep` packages of a release.
 * Without it, the computer has the builds of this checkout.
 */
export async function computer(cloud: Cloud, nodeId: string, packages?: string) {
  const load = (name: string, entry = "index.js") =>
    import(
      pathToFileURL(
        packages
          ? join(packages, "node_modules/@starkeep", name, "dist", entry)
          : join(REPOSITORY, "packages", name, "dist", entry),
      ).href
    );
  const { createHttpSyncTransport, createSyncEngine } = await load("sync-engine");
  const { MockObjectStorageAdapter } = await load("storage-adapter");
  const sqlite = await load("storage-sqlite");
  const { nodeSqliteDriver } = await load("storage-sqlite", "node-entry.js");

  const db = new sqlite.SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  const raw = db.getRawDatabase();
  const table = sqlite.appSyncableTableName(APP, TABLE) as string;
  sqlite.registerAppSyncableNamespace(raw, APP, probeTables());
  const namespaces = new sqlite.SqliteAppSyncableNamespaceStore(raw);
  const applier = new sqlite.SqliteAppSyncableApplier(raw, namespaces);
  const clock = createHLCClock({ nodeId });
  const answers: Answer[] = [];
  const requests: string[] = [];
  const engine = createSyncEngine({
    localDatabaseAdapter: db,
    localObjectStorage: new MockObjectStorageAdapter(),
    remoteObjectStorage: new MockObjectStorageAdapter(),
    // The release's own transport decides which answers refuse the rows.
    transport: createHttpSyncTransport({
      baseUrl: "https://cloud.example",
      async fetch(_url: string, { body }: { body: string }) {
        const started = performance.now();
        const at = new Date().toISOString();
        requests.push(body);
        const { status, text } = await cloud.exchange(body);
        const answer = status === 200 ? (JSON.parse(text) as SyncExchangeResponse) : undefined;
        const { appSyncableRows: sent = [] } = JSON.parse(body) as SyncExchangeRequest;
        answers.push({
          status,
          at,
          ms: Math.round(performance.now() - started),
          bytes: Buffer.byteLength(JSON.stringify(text)),
          rows: answer?.appSyncableRows?.length ?? 0,
          sent: sent.length,
          sentBytes: sent.length > 0 ? bytesInReply(sent) : 0,
        });
        return new Response(text, { status });
      },
    }),
    clock,
    syncState: createMemorySyncStateStore(),
    syncCommonRecords: false,
    appSyncableSource: { namespaces, applier },
  }) as SyncEngine;
  return {
    engine,
    answers,
    requests,
    async add(id: string, note: string): Promise<void> {
      const timestamp = clock.now();
      const row = { record_id: id, note, updated_at: serializeHLC(timestamp), deleted_at: null };
      await applier.apply({ timestamp, appId: APP, table: TABLE, op: "insert", row });
    },
    async change(id: string, note: string): Promise<void> {
      const timestamp = clock.now();
      const row = { note, updated_at: serializeHLC(timestamp) };
      const where = { record_id: id };
      await applier.apply({ timestamp, appId: APP, table: TABLE, op: "update", row, where });
    },
    notes: () =>
      new Map<string, string>(
        (raw.prepare(`SELECT record_id, note FROM ${table}`).all() as Record<string, string>[]).map(
          (r) => [r["record_id"]!, r["note"]!],
        ),
      ),
  };
}
type Computer = Awaited<ReturnType<typeof computer>>;

/** How many of the computer's notes hold `text`, compared whole. */
const holding = (device: Computer, prefix: string, text: string) =>
  [...device.notes()].filter(([id, note]) => id.startsWith(prefix) && note === text).length;

const listed = (name: string, answers: readonly Answer[]) => {
  for (const answer of answers) console.log(`answer ${name} ${JSON.stringify(answer)}`);
};

const largest = (answers: readonly Answer[]) =>
  `${answers.length} answers, the largest ${Math.max(...answers.map((a) => a.bytes))} bytes, ` +
  `the slowest ${Math.max(...answers.map((a) => a.ms))} ms`;

/** That the last answer was the function's failure, and not a refused sign-in or a throttle. */
export function expectFunctionFailed(answers: readonly Pick<Answer, "status">[]): void {
  const status = answers.at(-1)?.status;
  assert.ok(status === 500 || status === 502, `the last answer has the status ${status}`);
}

function expectWithinGoals(answers: readonly Answer[]): void {
  for (const { status, ms, bytes } of answers) {
    assert.equal(status, 200);
    assert.ok(ms <= LONGEST_ANSWER_MS, `an answer took ${ms} ms`);
    // The positions, the digest and the names travel beside the rows.
    assert.ok(bytes <= MAX_ANSWER_BYTES + 100_000, `an answer of ${bytes} bytes`);
  }
}

/** That each request kept the limits of a push. */
export function expectSentWithinGoals(answers: readonly Omit<Answer, "rows">[]): void {
  assert.ok(
    answers.some(({ sent }) => sent > 0),
    "no request carried a row",
  );
  for (const { status, ms, sentBytes } of answers) {
    assert.equal(status, 200);
    assert.ok(ms <= LONGEST_PUSH_MS, `a request took ${ms} ms`);
    // The brackets around the rows count as well.
    assert.ok(sentBytes <= MAX_REQUEST_BYTES + 10, `a request with ${sentBytes} bytes of rows`);
  }
}

async function step(name: string, work: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  const said = await work();
  console.log(`ok   ${name} (${Date.now() - started} ms)${said ? `: ${said}` : ""}`);
}

const LONG = "x".repeat(8_000);
const LONGER = "y".repeat(60_000);
/** Almost 1 MiB, the most that Aurora DSQL stores in one text. The emoji doubles its memory. */
const LONGEST = `🏔${"z".repeat(950_000)}`;
/**
 * Letters of two bytes. A gateway that hands the function each of them as an
 * escape of six letters would refuse a request that keeps the limit.
 */
const CYRILLIC = "д".repeat(6_000);

/** What only a real cloud can tell the steps. */
export interface Measures {
  /** The memory in MB of each request since a time, once the log holds `count` of them. */
  memory(fromMs: number, count: number): Promise<number[]>;
  /** The units of the database between two times. */
  units(fromMs: number, toMs: number): Promise<number>;
  /** Waits for the next whole minute, because CloudWatch counts by the minute. */
  nextMinute(): Promise<number>;
}

const BATCHES = 3;
const ANSWERS_IN_BATCH = 200;

/**
 * The units of one answer with one new row, for each batch. The phone's request
 * repeats, so nothing but the answers uses the database. CloudWatch counts some
 * units up to a minute late, so quiet minutes follow each batch and count for it.
 */
async function unitsOfAnswer(cloud: Cloud, released: string, measures: Measures) {
  const phone = await computer(cloud, "e2e-units", released);
  await phone.engine.sync();
  await plant(cloud, writer("e2e-news"), 1, "news");
  await phone.engine.exchange({ push: false });
  assert.equal(phone.answers.at(-1)?.rows, 1);
  const request = phone.requests.at(-1)!;
  const quiet = async () => {
    await measures.nextMinute();
    return measures.nextMinute();
  };
  const idleFrom = await quiet();
  const starts = [await quiet()];
  for (let batch = 0; batch < BATCHES; batch += 1) {
    for (let i = 0; i < ANSWERS_IN_BATCH; i += 1) {
      const { status, text } = await cloud.exchange(request);
      assert.equal(status, 200);
      const { appSyncableRows } = JSON.parse(text) as SyncExchangeResponse;
      assert.equal(appSyncableRows?.length, 1);
    }
    starts.push(await quiet());
  }
  console.log(`minutes ${JSON.stringify({ idleFrom, starts })}`);
  const idle = (await measures.units(idleFrom, starts[0]!)) / (starts[0]! - idleFrom);
  const each: number[] = [];
  for (const [i, from] of starts.slice(0, -1).entries()) {
    const to = starts[i + 1]!;
    const units = await measures.units(from, to);
    assert.ok(units > 0, "CloudWatch names no units of the answers");
    each.push((units - idle * (to - from)) / ANSWERS_IN_BATCH);
  }
  console.log(`units of an answer in each batch: ${each.map((u) => u.toFixed(4)).join(", ")}`);
  return each.reduce((sum, u) => sum + u, 0) / each.length;
}

/** Against a cloud without the limit, whose function fails. Answers the units of one answer. */
export async function stepsBefore(
  cloud: Cloud,
  released: string,
  measures: Measures,
): Promise<number> {
  let units = 0;
  await step("the units of an answer with one new row", async () => {
    await clear(cloud);
    units = await unitsOfAnswer(cloud, released, measures);
    return units.toFixed(4);
  });
  await step("a computer of the last release gets nothing of 1,000 long rows", async () => {
    // A second writer would halve the rows that the cloud reads of the phone at once.
    await clear(cloud);
    await plant(cloud, writer("e2e-phone"), 1_000, LONG);
    const laptop = await computer(cloud, "e2e-laptop-before", released);
    await laptop.add("mine-before", "from the laptop");
    await assert.rejects(laptop.engine.sync());
    expectFunctionFailed(laptop.answers);
    assert.equal(laptop.notes().size, 1);
    return JSON.stringify(laptop.answers);
  });
  return units;
}

export async function stepsAfter(
  cloud: Cloud,
  released: string,
  measures: Measures,
): Promise<void> {
  await step(
    "the computer of the last release gets all 1,000 rows, and its change leaves it",
    async () => {
      await clear(cloud);
      await plant(cloud, writer("e2e-phone"), 1_000, LONG);
      const laptop = await computer(cloud, "e2e-laptop", released);
      await laptop.add("mine", "from the laptop");
      const { complete } = await laptop.engine.sync();
      listed("laptop", laptop.answers);
      assert.ok(complete);
      assert.equal(holding(laptop, "e2e-phone", LONG), 1_000);
      expectWithinGoals(laptop.answers);
      const desktop = await computer(cloud, "e2e-desktop");
      await desktop.engine.sync();
      assert.equal(desktop.notes().get("mine"), "from the laptop");
      return largest(laptop.answers);
    },
  );

  await step("rows of 60,000 letters and of almost 1 MiB arrive whole", async () => {
    await plant(cloud, writer("e2e-longer"), 100, LONGER);
    await plant(cloud, writer("e2e-longest"), 25, LONGEST);
    const fromMs = Date.now();
    const tablet = await computer(cloud, "e2e-tablet");
    await tablet.engine.exchange({ push: false });
    const during = await tablet.engine.verify();
    assert.equal(during.settled, false);
    assert.deepEqual([during.missingLocally, during.missingAtPeer], [0, 0]);
    assert.ok(during.pendingDownload > 0, "the check names no row to download");
    const { complete } = await tablet.engine.sync();
    assert.ok(complete);
    assert.equal(holding(tablet, "e2e-longer", LONGER), 100);
    assert.equal(holding(tablet, "e2e-longest", LONGEST), 25);
    const settled = await tablet.engine.verify();
    assert.deepEqual(
      [settled.settled, settled.missingLocally, settled.missingAtPeer],
      [true, 0, 0],
    );
    // One container serves all of these, and its memory grows over the first ones.
    for (const enough = tablet.answers.length + 15; tablet.answers.length < enough; ) {
      const again = await computer(cloud, `e2e-again-${tablet.answers.length}`);
      await again.engine.sync();
      tablet.answers.push(...again.answers);
    }
    listed("tablet", tablet.answers);
    const used = await measures.memory(fromMs, tablet.answers.length);
    console.log(`memory ${JSON.stringify(used)}`);
    expectWithinGoals(tablet.answers);
    assert.ok(Math.max(...used) <= MOST_MEMORY_MB, `Max Memory Used: ${used.join(", ")} MB`);
    return `${largest(tablet.answers)}, Max Memory Used: ${Math.max(...used)} MB, still to download during the arrival: ${during.pendingDownload}`;
  });

  await step("the measuring reads the index of writer and time", async () => {
    await plant(cloud, writer("e2e-short"), 800, "short");
    const index = appTableObjectName(
      cloudAppTableName(APP, TABLE),
      ...["user_id", "node_id", "updated_at"],
    );
    const said: string[] = [];
    // A row can hold two texts of 1 MiB, and these hold one, so their time counts twice.
    for (const [nodeId, window, times] of [
      ["e2e-longest", 25, 2],
      ["e2e-short", 800, 1],
    ] as const) {
      const scan = { nodeId, since: null };
      const query = buildMeasureSinceForNode(ownerScopedCompiler(cloud.sub), NOTES, scan, window);
      const plan = await cloud.database((sql) =>
        sql<Record<string, string>>(`EXPLAIN ANALYZE ${query.sql}`, [...query.parameters]),
      );
      const text = plan.map((line) => Object.values(line)[0]).join("\n");
      console.log(text);
      const ms = Number(/Execution Time: ([\d.]+) ms/.exec(text)?.[1]);
      assert.ok(ms * times <= LONGEST_MEASURING_MS, `the measuring of ${nodeId} took ${ms} ms`);
      assert.ok(text.includes(index), `the plan does not name ${index}`);
      said.push(`${nodeId} ${ms} ms`);
    }
    return said.join(", ");
  });
}

/** Against the updated cloud too, but apart, because CloudWatch makes these steps slow. */
export async function stepsUnits(
  cloud: Cloud,
  released: string,
  measures: Measures,
  unitsBefore: number,
): Promise<void> {
  await step("an answer with one new row costs no more than before", async () => {
    // As in `before`: each writer of the steps above adds a mark that every answer reads.
    await clear(cloud);
    const after = await unitsOfAnswer(cloud, released, measures);
    assert.ok(after - unitsBefore <= MOST_MORE_UNITS_PER_ANSWER, `${unitsBefore}, then ${after}`);
    return `${unitsBefore.toFixed(4)} units before the update, ${after.toFixed(4)} after it`;
  });
}

const addNotes = async (device: Computer, prefix: string, count: number, text: string) => {
  for (let i = 0; i < count; i += 1) await device.add(`${prefix}-${i}`, text);
};

/** How many of the member's notes in the cloud hold `text`, compared whole by the database. */
const stored = (cloud: Cloud, text: string): Promise<number> =>
  cloud.database(async (sql) => {
    const [row] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${NOTES} WHERE user_id = $1 AND note = $2`,
      [cloud.sub, text],
    );
    return row!.n;
  });

const largestSent = (answers: readonly Answer[]) =>
  `${answers.length} requests, at most ${Math.max(...answers.map((a) => a.sent))} rows and ` +
  `${Math.max(...answers.map((a) => a.sentBytes))} bytes of rows in one, ` +
  `the slowest ${Math.max(...answers.map((a) => a.ms))} ms`;

/** That the function never got the last request, because the request was too large. */
export function expectTooLarge(answers: readonly Pick<Answer, "status">[]): void {
  assert.equal(answers.at(-1)?.status, 413);
}

/** A computer of the last release keeps 1,000 long rows, and one of this checkout sends them. */
async function oldAndNewComputer(cloud: Cloud, released: string): Promise<void> {
  await step(
    "a computer of the last release sends short rows and none of 1,000 long ones",
    async () => {
      await clear(cloud);
      const laptop = await computer(cloud, "e2e-send-released", released);
      await laptop.add("short", "from the laptop");
      await laptop.engine.sync();
      assert.equal(await stored(cloud, "from the laptop"), 1);
      await addNotes(laptop, "long", 1_000, LONG);
      await assert.rejects(laptop.engine.sync());
      expectTooLarge(laptop.answers);
      assert.equal(await stored(cloud, LONG), 0);
      assert.equal(holding(laptop, "long", LONG), 1_000);
    },
  );
  await step("a computer of this checkout sends all 1,000 long rows", async () => {
    const laptop = await computer(cloud, "e2e-send-new");
    await addNotes(laptop, "long", 1_000, LONG);
    const { complete } = await laptop.engine.sync();
    assert.ok(complete);
    assert.equal(await stored(cloud, LONG), 1_000);
    expectSentWithinGoals(laptop.answers);
    return largestSent(laptop.answers);
  });
}

/** Against a cloud without the limit, which stores the rows and cannot send them to a device. */
export async function stepsSendBefore(cloud: Cloud, released: string): Promise<void> {
  await oldAndNewComputer(cloud, released);
  // The steps above pass on a cloud with the limit as well.
  await step("the cloud has no limit of answers, because an answer above 6 MB fails", async () => {
    // One writer alone, as in `before`: a second one would halve the rows of an answer.
    await clear(cloud);
    const phone = writer("e2e-phone");
    await plant(cloud, phone, 500, LONG);
    // About 4 MB arrive, so only the size can fail the answers below.
    const tablet = await computer(cloud, "e2e-send-half", released);
    await tablet.engine.sync();
    assert.equal(holding(tablet, "e2e-phone", LONG), 500);
    await plant(cloud, phone, 500, LONG);
    // Twice, because any cloud can fail once.
    const failures: Answer[] = [];
    for (const nodeId of ["e2e-send-old-cloud", "e2e-send-old-cloud-again"]) {
      const desktop = await computer(cloud, nodeId, released);
      await assert.rejects(desktop.engine.sync());
      expectFunctionFailed(desktop.answers);
      failures.push(desktop.answers.at(-1)!);
    }
    return JSON.stringify(failures);
  });
}

export async function stepsSendAfter(
  cloud: Cloud,
  released: string,
  measures: Measures,
  /** Lets more than a minute pass, so that the next sync counts as a separate try. */
  aMinute: () => Promise<unknown> = () => new Promise((done) => setTimeout(done, 61_000)),
): Promise<void> {
  await oldAndNewComputer(cloud, released);

  await step("rows of every size leave a computer whole", async () => {
    await clear(cloud);
    const laptop = await computer(cloud, "e2e-send-sizes");
    await addNotes(laptop, "long", 2_000, LONG);
    await addNotes(laptop, "longer", 200, LONGER);
    await addNotes(laptop, "longest", 20, LONGEST);
    await addNotes(laptop, "cyrillic", 500, CYRILLIC);
    const from = await measures.nextMinute();
    const { complete } = await laptop.engine.sync();
    // CloudWatch counts some units up to a minute late.
    await measures.nextMinute();
    const to = await measures.nextMinute();
    listed("laptop", laptop.answers);
    assert.ok(complete);
    const used = await measures.memory(from, laptop.answers.length);
    console.log(`memory ${JSON.stringify(used)}`);
    expectSentWithinGoals(laptop.answers);
    assert.ok(Math.max(...used) <= MOST_MEMORY_MB, `Max Memory Used: ${used.join(", ")} MB`);

    const desktop = await computer(cloud, "e2e-send-desktop");
    await desktop.engine.sync();
    for (const [prefix, count, text] of [
      ["long-", 2_000, LONG],
      ["longer-", 200, LONGER],
      ["longest-", 20, LONGEST],
      ["cyrillic-", 500, CYRILLIC],
    ] as const) {
      assert.equal(holding(desktop, prefix, text), count);
    }
    const units = await measures.units(from, to);
    assert.ok(units > 0, "CloudWatch names no units of the import");
    return `${largestSent(laptop.answers)}, Max Memory Used: ${Math.max(...used)} MB, ${units.toFixed(1)} units`;
  });

  await step("an entry that no request can carry holds back only the later ones", async () => {
    await clear(cloud);
    const laptop = await computer(cloud, "e2e-send-large");
    await addNotes(laptop, "older", 5, "older");
    await laptop.add("large", "x".repeat(7_000_000));
    await addNotes(laptop, "newer", 5, "newer");
    for (let tries = 0; tries < 3; tries += 1) {
      if (tries > 0) await aMinute();
      await assert.rejects(laptop.engine.sync());
      expectTooLarge(laptop.answers);
    }
    assert.deepEqual([await stored(cloud, "older"), await stored(cloud, "newer")], [5, 0]);
    await aMinute();
    const check = await laptop.engine.checkNow();
    assert.deepEqual([check.settled, check.missingAtPeer, check.missingLocally], [true, 6, 0]);

    await laptop.change("large", "short");
    const { complete } = await laptop.engine.sync();
    assert.ok(complete);
    assert.deepEqual([await stored(cloud, "short"), await stored(cloud, "newer")], [1, 5]);
  });
}

/** The real cloud of the run, as a computer of `member` reaches it. */
async function cloudOf(
  config: TestStackConfig,
  session: Parameters<Parameters<typeof onTestCloud>[0]>[2],
  member: { email: string; password: string; sub: string },
): Promise<Cloud> {
  const { Parameter } = await new SSMClient({ region: REGION }).send(
    new GetParameterCommand({
      Name: `/${config.stackPrefix}/app-creds/${APP}`,
      WithDecryption: true,
    }),
  );
  const { hmacSecret } = JSON.parse(Parameter!.Value!) as { hmacSecret: string };
  const dataServerUrl = `${config.apiGatewayUrl}/apps/${APP}`;
  let token = { at: 0, id: "" };
  return {
    sub: member.sub,
    async exchange(body) {
      // The sign-in lasts an hour.
      if (Date.now() - token.at > 30 * 60_000) {
        const { idToken } = await cloudAppTokens(config, member.email, member.password);
        token = { at: Date.now(), id: idToken };
      }
      const res = await signedFetch({ appId: APP, hmacSecret, dataServerUrl }, "/sync/exchange", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [USER_TOKEN_HEADER]: token.id,
          [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
        },
        body,
      });
      return { status: res.status, text: await res.text() };
    },
    database: (work) => asAppRole({ config, region: REGION, session }, APP, work),
  };
}

function measuresOf(config: TestStackConfig): Measures {
  const minute = 60_000;
  const pause = () => new Promise((done) => setTimeout(done, 5_000));
  return {
    async memory(fromMs, count) {
      const logs = new CloudWatchLogsClient({ region: REGION });
      const group = `/aws/lambda/${config.stackPrefix}-app-cloud-data-server-api`;
      for (const deadline = Date.now() + 180_000; ; await pause()) {
        const used = memoryUsed(await readLogMessages(logs, group, fromMs, Date.now(), "REPORT"));
        if (used.length >= count) return used;
        assert.ok(Date.now() < deadline, `the log names ${used.length} of ${count} requests`);
      }
    },
    async nextMinute() {
      const at = Math.ceil((Date.now() + 1) / minute) * minute;
      await new Promise((done) => setTimeout(done, at - Date.now()));
      return at;
    },
    async units(fromMs, toMs) {
      const database = await stackDatabase(config.stackPrefix, REGION);
      // CloudWatch shows a minute a few minutes later.
      const shown = toMs + 5 * minute - Date.now();
      await new Promise((done) => setTimeout(done, Math.max(0, shown)));
      const { stdout } = await promisify(execFile)("aws", [
        ...["cloudwatch", "get-metric-statistics", "--region", REGION, "--output", "json"],
        ...["--namespace", "AWS/AuroraDSQL", "--metric-name", "TotalDPU"],
        ...["--dimensions", `Name=ClusterId,Value=${database!.identifier}`],
        ...["--start-time", new Date(fromMs).toISOString()],
        ...["--end-time", new Date(toMs).toISOString()],
        ...["--period", "60", "--statistics", "Sum"],
      ]);
      const { Datapoints } = JSON.parse(stdout) as { Datapoints: { Sum: number }[] };
      return Datapoints.reduce((sum, point) => sum + point.Sum, 0);
    },
  };
}

/** What `before` leaves for `units`. */
interface Kept {
  readonly member: Awaited<ReturnType<typeof addAccount>>;
  readonly unitsBefore?: number;
}
const keptPath = (paths: RunPaths) => join(paths.dataDir, "answer-size.json");
const keep = (paths: RunPaths, kept: Kept) =>
  writeFileSync(keptPath(paths), JSON.stringify(kept, null, 2), { mode: 0o600 });

async function keptOf(paths: RunPaths, config: TestStackConfig): Promise<Kept> {
  if (existsSync(keptPath(paths)))
    return JSON.parse(readFileSync(keptPath(paths), "utf-8")) as Kept;
  const name = `answer-size-${randomBytes(2).toString("hex")}@starkeep.test`;
  const kept = { member: await addAccount(config, name) };
  keep(paths, kept);
  return kept;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const phase = process.argv[2];
  const released = process.env.STARKEEP_RELEASED_PACKAGES;
  onTestCloud(async (paths, config, admin) => {
    assert.ok(
      phase && ["before", "after", "units", "send-before", "send-after"].includes(phase),
      "name the phase: before, after, units, send-before or send-after",
    );
    assert.ok(released, "STARKEEP_RELEASED_PACKAGES names no folder");
    const kept = await keptOf(paths, config);
    const cloud = await cloudOf(config, admin, kept.member);
    const measures = measuresOf(config);
    if (phase === "before") {
      keep(paths, { ...kept, unitsBefore: await stepsBefore(cloud, released, measures) });
      return;
    }
    try {
      if (phase === "send-before") await stepsSendBefore(cloud, released);
      else if (phase === "send-after") await stepsSendAfter(cloud, released, measures);
      else {
        assert.ok(kept.unitsBefore !== undefined, "run the phase before first");
        if (phase === "after") await stepsAfter(cloud, released, measures);
        else await stepsUnits(cloud, released, measures, kept.unitsBefore);
      }
    } finally {
      await clear(cloud);
    }
  }).catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
