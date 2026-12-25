/**
 * What `DatabaseAdapter.batch` promises, as cases that each store runs against
 * itself: all of a list is stored or none of it.
 *
 * Another device asks a store for everything newer than the newest time it has
 * seen. When it asks between two rows of one time, it never asks for the second
 * row again, so a change that reaches the store in parts can stay incomplete on
 * that device for good. The cases therefore read the whole store after each
 * interruption, with the marks that a sync reports from, and compare it with
 * the store before the batch.
 *
 * Plain functions that throw, for the reason that `app-syncable-applier.ts`
 * gives: this package is published, and must not depend on a test runner.
 */

import {
  createStarkeepId,
  serializeHLC,
  type DataRecord,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "../database/adapter.js";
import { commonDataQuerySchema } from "../database/common-data-query-schemas.js";
import type { BatchOperation } from "../database/types.js";

/**
 * How a statement goes wrong: the database refuses it, the process stops before
 * it, or the process stops after it and before its answer.
 */
export type Interruption = "error" | "stop-before" | "stop-after";

export interface BatchStatements {
  /** Let the `at`-th statement from now go wrong, counted from 1. After a stop, every later one fails. */
  interrupt(at: number, how: Interruption): void;
  /** Give the store a connection again, as a new process would, and end the interruption. */
  recover(): Promise<void>;
}

/** One empty store. */
export interface BatchHarness {
  /** Read anew for each use, because `recover` may replace it. */
  readonly adapter: DatabaseAdapter;
}

/** An empty store whose statements a case can interrupt. */
export interface InterruptibleBatchHarness extends BatchHarness {
  readonly statements: BatchStatements;
}

export interface BatchConformanceCase<H extends BatchHarness = BatchHarness> {
  readonly name: string;
  /** `open` gives a new, empty store at each call. */
  run(open: () => Promise<H>): Promise<void>;
}

// ---- Assertions ------------------------------------------------------------

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`[batch conformance] ${message}`);
}

/** JSON with sorted keys, so two equal rows give one text. */
function text(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    1,
  );
}

function same(actual: unknown, expected: unknown, what: string): void {
  const [a, e] = [text(actual), text(expected)];
  check(a === e, `${what}\n  expected: ${e}\n  actual:   ${a}`);
}

async function rejects(run: () => Promise<unknown>, what: string): Promise<void> {
  let rejected = false;
  try {
    await run();
  } catch {
    rejected = true;
  }
  check(rejected, `${what}: expected an error`);
}

// ---- Rows ------------------------------------------------------------------

const at = (nodeId: string, wallTime: number): HLCTimestamp => ({ wallTime, counter: 0, nodeId });
const id = (n: number) => createStarkeepId(`01J0000000000000000000${String(n).padStart(4, "0")}`);

const TYPE = "image/jpeg";
/** A photo with metadata and labels. */
const PHOTO = id(1);
/** A photo that was deleted at `DELETED`, with its metadata and labels. */
const TRASHED = id(2);
/** A photo that only a batch stores. */
const NEW = id(3);
const DELETED = at("laptop", 50);
/** The time of the change under test, by a writer that the store does not know yet. */
const NOW = at("phone", 1_000);

function photo(recordId: StarkeepId, updatedAt: HLCTimestamp): DataRecord {
  return {
    kind: "data",
    id: recordId,
    type: TYPE,
    createdAt: updatedAt,
    updatedAt,
    deletedAt: null,
    version: 1,
    contentHash: `sha256:${recordId}`,
    objectStorageKey: `common-data/image/${recordId}`,
    mimeType: TYPE,
    sizeBytes: 1,
    originalFilename: null,
    originalCreatedAt: null,
    originalUpdatedAt: null,
    originAppId: "photos",
    parentId: null,
  } as DataRecord;
}

function label(
  recordId: StarkeepId,
  key: string,
  value: string,
  updatedAt: HLCTimestamp,
  deletedAt: HLCTimestamp | null = null,
): RecordLabel {
  return {
    recordId,
    appId: "photos",
    key,
    value,
    recordType: TYPE,
    createdAt: updatedAt,
    updatedAt,
    nodeId: updatedAt.nodeId,
    deletedAt,
  };
}

const PHOTO_READ = photo(PHOTO, at("laptop", 10));

/** Stores the two photos through the single methods. */
async function seed(adapter: DatabaseAdapter): Promise<void> {
  await adapter.put(PHOTO_READ);
  await adapter.putMetadata(TYPE, { recordId: PHOTO, width: 100, height: 50 });
  await adapter.putLabel(label(PHOTO, "album", "a", at("laptop", 11)));
  await adapter.putLabel(label(PHOTO, "mark", "x", at("laptop", 12)));
  await adapter.putLabel(label(PHOTO, "newest", "", at("laptop", 5_000)));
  await adapter.put(photo(TRASHED, at("laptop", 20)));
  await adapter.putMetadata(TYPE, { recordId: TRASHED, width: 7 });
  await adapter.putLabel(label(TRASHED, "album", "a", at("laptop", 21)));
  await adapter.putLabel(label(TRASHED, "withdrawn", "", at("laptop", 22), at("laptop", 22)));
  await adapter.delete(TRASHED, DELETED);
  await adapter.tombstoneMetadata(TYPE, TRASHED, DELETED);
  await adapter.tombstoneLabelsForRecord(TRASHED, DELETED);
}

async function allLabels(adapter: DatabaseAdapter): Promise<RecordLabel[]> {
  const labels: RecordLabel[] = [];
  let cursor: string | undefined;
  do {
    const page = await adapter.queryLabels(cursor === undefined ? {} : { cursor });
    labels.push(...page.labels);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return labels;
}

/** Everything that the store holds, and the marks that a sync reports. */
async function contents(adapter: DatabaseAdapter) {
  const target = { kind: "metadata", category: "image" } as const;
  const live = await adapter.queryCommonData(target, {
    mode: "rows",
    table: commonDataQuerySchema(target).name,
    select: null,
    joins: [],
    where: [],
    order: [{ column: "record_id", direction: "asc", nulls: "first" }],
    limit: 100,
    pageToken: null,
    include: [],
  });
  check(live.mode === "rows", "expected rows of metadata");
  const ids = [PHOTO, TRASHED, NEW];
  return {
    records: await each(ids, (recordId) => adapter.get(recordId)),
    metadata: await each(ids, (recordId) => adapter.getMetadata(TYPE, recordId)),
    liveMetadata: live.rows.map((row) => row["record_id"]),
    labels: await allLabels(adapter),
    marks: await adapter.getNodeWatermarks(),
    labelMarks: await adapter.getLabelNodeWatermarks(),
  };
}

/** One after the other: a connection of Aurora DSQL runs one statement at a time. */
async function each<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) out.push(await read(item));
  return out;
}

async function seeded<H extends BatchHarness>(open: () => Promise<H>): Promise<H> {
  const store = await open();
  await seed(store.adapter);
  return store;
}

// ---- Operations ------------------------------------------------------------

/** One operation of each type. Each one changes the seeded store. */
const OPERATIONS: readonly BatchOperation[] = [
  { type: "put", record: photo(NEW, NOW) },
  { type: "putMetadata", recordType: TYPE, row: { recordId: NEW, width: 640, height: 480 } },
  {
    type: "putLabels",
    labels: [label(NEW, "album", "a", NOW), label(PHOTO, "mark", "x", NOW, NOW)],
  },
  {
    type: "upsertLabels",
    labels: [
      { recordId: PHOTO, appId: "photos", key: "set", value: "", recordType: TYPE, hlc: NOW },
    ],
  },
  {
    type: "replaceLabelValues",
    replacements: [
      {
        recordId: PHOTO,
        appId: "photos",
        key: "album",
        values: ["b", "c"],
        recordType: TYPE,
        hlc: NOW,
      },
    ],
  },
  {
    type: "retractLabels",
    retractions: [{ recordId: PHOTO, appId: "photos", key: "newest", hlc: NOW }],
  },
  {
    type: "putSnapshot",
    record: { ...photo(TRASHED, NOW), createdAt: at("laptop", 20) },
    replaces: DELETED,
  },
  { type: "restoreMetadata", typeId: TYPE, recordId: TRASHED },
  { type: "restoreLabels", recordId: TRASHED, deletedAt: DELETED, hlc: NOW },
  { type: "delete", id: PHOTO, hlc: NOW },
  { type: "tombstoneMetadata", typeId: TYPE, recordId: PHOTO, hlc: NOW },
  { type: "tombstoneLabels", recordId: PHOTO, hlc: NOW },
];

/** The same write through the method of its own. */
async function single(adapter: DatabaseAdapter, operation: BatchOperation): Promise<void> {
  switch (operation.type) {
    case "put":
      return adapter.put(operation.record);
    case "delete":
      return adapter.delete(operation.id, operation.hlc);
    case "putSnapshot":
      await adapter.putSnapshot(operation.record, { replaces: operation.replaces });
      return;
    case "putMetadata":
      return adapter.putMetadata(operation.recordType, operation.row);
    case "tombstoneMetadata":
      return adapter.tombstoneMetadata(operation.typeId, operation.recordId, operation.hlc);
    case "restoreMetadata":
      return adapter.restoreMetadata(operation.typeId, operation.recordId);
    case "putLabels":
      for (const l of operation.labels) await adapter.putLabel(l);
      return;
    case "upsertLabels":
      return adapter.upsertLabels([...operation.labels]);
    case "retractLabels":
      return adapter.retractLabels([...operation.retractions]);
    case "replaceLabelValues":
      return adapter.replaceLabelValues([...operation.replacements]);
    case "tombstoneLabels":
      return adapter.tombstoneLabelsForRecord(operation.recordId, operation.hlc);
    case "restoreLabels":
      return adapter.restoreLabelsForRecord(operation.recordId, operation.deletedAt, operation.hlc);
  }
}

/** Stores `operations` as one batch, and compares the store with the single methods' result. */
async function equalsSingleWrites(
  open: () => Promise<BatchHarness>,
  operations: readonly BatchOperation[],
): Promise<void> {
  const [batched, separate] = [await seeded(open), await seeded(open)];
  const before = text(await contents(batched.adapter));
  const result = await batched.adapter.batch(operations);
  for (const operation of operations) await single(separate.adapter, operation);
  check(result.stored, "a batch without a failing guard is stored");
  const after = await contents(batched.adapter);
  check(text(after) !== before, "the batch changes the store");
  same(after, await contents(separate.adapter), "the batch stores what the single methods store");
}

/** Asserts that `operations` answers `stored: false` and leaves the store alone. */
async function undone(
  adapter: DatabaseAdapter,
  operations: readonly BatchOperation[],
  what: string,
): Promise<void> {
  const before = await contents(adapter);
  same(await adapter.batch(operations), { stored: false, labels: [] }, what);
  same(await contents(adapter), before, `${what}: the store is as before`);
}

/** Lets each statement of the batch of every operation go wrong once. */
async function interruptEachStatement(
  open: () => Promise<InterruptibleBatchHarness>,
  how: Interruption,
): Promise<void> {
  const reference = await seeded(open);
  await reference.adapter.batch(OPERATIONS);
  const whole = text(await contents(reference.adapter));

  const store = await seeded(open);
  const before = text(await contents(store.adapter));
  // More statements than operations: the transaction has its own.
  for (let n = 1; ; n++) {
    check(n < 200, "the batch ends");
    store.statements.interrupt(n, how);
    let finished = true;
    try {
      await store.adapter.batch(OPERATIONS);
    } catch {
      finished = false;
    }
    await store.statements.recover();
    const now = text(await contents(store.adapter));
    if (now !== before) {
      same(JSON.parse(now), JSON.parse(whole), `${how} at statement ${n}: the change is whole`);
      check(n > OPERATIONS.length, `${how} at statement ${n}: a change appears only at the end`);
      check(finished || how === "stop-after", `${how} at statement ${n}: an error stores nothing`);
      return;
    }
    check(!finished, `${how} at statement ${n}: a batch that reports success is stored`);
  }
}

// ---- Cases -----------------------------------------------------------------

export const batchConformance: readonly BatchConformanceCase[] = [
  ...OPERATIONS.map((operation) => ({
    name: `stores ${operation.type} alone as its own method does`,
    run: (open: () => Promise<BatchHarness>) => equalsSingleWrites(open, [operation]),
  })),
  {
    name: "stores one operation of each type in the order of the list",
    run: (open) => equalsSingleWrites(open, OPERATIONS),
  },
  {
    name: "stores an empty batch, and empty lists of labels, without a change",
    async run(open) {
      const { adapter } = await seeded(open);
      const before = await contents(adapter);
      const empty: BatchOperation[] = [
        { type: "putLabels", labels: [] },
        { type: "upsertLabels", labels: [] },
        { type: "retractLabels", retractions: [] },
        { type: "replaceLabelValues", replacements: [] },
      ];
      same(await adapter.batch([]), { stored: true, labels: [] }, "an empty batch");
      same(await adapter.batch(empty), { stored: true, labels: [] }, "empty lists");
      same(await contents(adapter), before, "the store is as before");
    },
  },
  {
    name: "raises the marks of both tables to the time of the change",
    async run(open) {
      const { adapter } = await seeded(open);
      await adapter.batch(OPERATIONS);
      same((await adapter.getNodeWatermarks())["phone"], NOW, "the mark of the records");
      same((await adapter.getLabelNodeWatermarks())["phone"], NOW, "the mark of the labels");
    },
  },
  {
    name: "keeps a newer label, and names only the labels that it wrote",
    async run(open) {
      const { adapter } = await seeded(open);
      const won = [label(PHOTO, "mark", "x", NOW, NOW), label(PHOTO, "fresh", "", NOW)];
      const lost = label(PHOTO, "newest", "", NOW, NOW);
      const labels = [won[0]!, lost, won[1]!];
      const first = await adapter.batch([{ type: "putLabels", labels }]);
      check(first.stored, "a label that loses undoes nothing");
      const byKey = (a: RecordLabel, b: RecordLabel) => (a.key < b.key ? -1 : 1);
      same([...first.labels].sort(byKey), [...won].sort(byKey), "the labels that won");
      const stored = await contents(adapter);
      same(
        stored.labels.find((l) => l.key === "newest"),
        label(PHOTO, "newest", "", at("laptop", 5_000)),
        "the newer label",
      );
      // A device sends a change again when the answer to it got lost.
      const again = await adapter.batch([{ type: "putLabels", labels }]);
      same(again, { stored: true, labels: [] }, "the same labels again");
      same(await contents(adapter), stored, "the store after the same labels again");
    },
  },
  {
    name: "stores the newest of several versions of one label in one list",
    async run(open) {
      const { adapter } = await seeded(open);
      const newest = label(PHOTO, "twice", "", at("phone", 1_002), at("phone", 1_002));
      const labels = [
        label(PHOTO, "twice", "", at("phone", 1_001)),
        newest,
        label(PHOTO, "twice", "", at("phone", 1_000)),
      ];
      const result = await adapter.batch([{ type: "putLabels", labels }]);
      same(result, { stored: true, labels: [newest] }, "the newest version");
      same(await adapter.getLabel(PHOTO, "photos", "twice", ""), newest, "the stored label");
    },
  },
  {
    name: "undoes the whole batch when a guard finds another version, wherever the guard stands",
    async run(open) {
      const { adapter } = await seeded(open);
      const others = OPERATIONS.filter((o) => o.type !== "putSnapshot");
      const guards: BatchOperation[] = [
        // The caller read an older version of the photo.
        { type: "putSnapshot", record: photo(PHOTO, NOW), replaces: at("laptop", 9) },
        // The caller found no photo.
        { type: "putSnapshot", record: photo(TRASHED, NOW), replaces: null },
      ];
      // The guard of a photo stands before the operation that changes the photo.
      const last = others.filter((o) => o.type !== "delete");
      for (const guard of guards) {
        await undone(adapter, [guard, ...others], "a guard that fails first");
        await undone(
          adapter,
          [...others.slice(0, 5), guard, ...others.slice(5)],
          "a guard that fails in the middle",
        );
        await undone(adapter, [...last, guard], "a guard that fails last");
      }
    },
  },
  {
    name: "undoes the whole batch when the store refuses the last operation",
    async run(open) {
      const { adapter } = await seeded(open);
      const before = await contents(adapter);
      // A bare category names no type, so nobody could decide who may read the row.
      const refused: BatchOperation = {
        type: "putMetadata",
        recordType: "image",
        row: { recordId: PHOTO, width: 1 },
      };
      await rejects(() => adapter.batch([...OPERATIONS, refused]), "a refused operation");
      same(await contents(adapter), before, "the store is as before");
      check((await adapter.batch(OPERATIONS)).stored, "the next batch is stored");
    },
  },
  {
    name: "lets one of two writers of a photo win, and the other one merge again",
    async run(open) {
      const { adapter } = await seeded(open);
      const change = (writer: HLCTimestamp, replaces: HLCTimestamp): BatchOperation[] => [
        { type: "putLabels", labels: [label(PHOTO, "by", writer.nodeId, writer)] },
        {
          type: "putSnapshot",
          record: { ...photo(PHOTO, writer), createdAt: PHOTO_READ.createdAt },
          replaces,
        },
      ];
      const [phone, tablet] = [at("phone", 1_000), at("tablet", 1_001)];
      check(
        (await adapter.batch(change(phone, PHOTO_READ.updatedAt))).stored,
        "the first writer wins",
      );
      const after = await contents(adapter);
      const second = await adapter.batch(change(tablet, PHOTO_READ.updatedAt));
      same(second, { stored: false, labels: [] }, "the second writer read an older photo");
      same(await contents(adapter), after, "nothing of the second writer is stored");
      check((await adapter.batch(change(tablet, phone))).stored, "the second try is stored");
      same((await adapter.get(PHOTO))?.updatedAt, tablet, "the photo of the second writer");
      same(
        (await allLabels(adapter)).filter((l) => l.key === "by").map((l) => l.value),
        ["phone", "tablet"],
        "the labels of both writers",
      );
    },
  },
  {
    name: "stores 2,500 labels of one time in one batch",
    async run(open) {
      const { adapter } = await seeded(open);
      const before = await contents(adapter);
      const labels = Array.from({ length: 2_500 }, (_, i) =>
        label(PHOTO, "tag", String(i).padStart(4, "0"), NOW),
      );
      const failed = await adapter.batch([
        { type: "putLabels", labels },
        { type: "putSnapshot", record: photo(PHOTO, NOW), replaces: null },
      ]);
      check(!failed.stored, "a failing guard undoes the labels");
      same(await contents(adapter), before, "the store is as before");

      const result = await adapter.batch([{ type: "putLabels", labels }]);
      check(result.stored, "the labels are stored");
      check(result.labels.length === 2_500, `the result names ${result.labels.length} labels`);
      const stored = (await allLabels(adapter)).filter((l) => l.key === "tag");
      check(stored.length === 2_500, `the store holds ${stored.length} labels`);
      check(
        stored.every((l) => serializeHLC(l.updatedAt) === serializeHLC(NOW)),
        "every label has the time of the change",
      );
      same((await adapter.getLabelNodeWatermarks())["phone"], NOW, "the mark of the labels");
    },
  },
];

/** For a store that runs statements. */
export const batchInterruptionConformance: readonly BatchConformanceCase<InterruptibleBatchHarness>[] =
  [
    {
      name: "stores all or nothing when the database refuses any one statement",
      run: (open) => interruptEachStatement(open, "error"),
    },
    {
      name: "stores all or nothing when the process stops before any one statement",
      run: (open) => interruptEachStatement(open, "stop-before"),
    },
    {
      name: "stores all or nothing when the process stops after any one statement",
      run: (open) => interruptEachStatement(open, "stop-after"),
    },
  ];

/**
 * For a store whose callers all write through one connection at the same time.
 * A connection of Aurora DSQL serves one request, and runs one statement at a
 * time.
 */
export const batchSharedConnectionConformance: readonly BatchConformanceCase[] = [
  {
    name: "keeps the write of another caller out of a batch that it undoes",
    async run(open) {
      const { adapter } = await seeded(open);
      const mine = label(PHOTO, "other-writer", "", at("tablet", 1_001));
      const failing: BatchOperation[] = [
        ...OPERATIONS.filter((o) => o.type !== "putSnapshot"),
        { type: "putSnapshot", record: photo(TRASHED, NOW), replaces: null },
      ];
      // Started in the same turn, so a batch that waits lets the label in.
      const [batch, other] = [adapter.batch(failing), adapter.putLabel(mine)];
      same(await batch, { stored: false, labels: [] }, "the batch");
      check(await other, "the other caller's label is written");
      same(await adapter.getLabel(PHOTO, "photos", "other-writer", ""), mine, "the label stays");
      check((await adapter.get(NEW)) === null, "nothing of the batch stays");
    },
  },
  {
    name: "stores two batches of two callers that start at once",
    async run(open) {
      const { adapter } = await seeded(open);
      const by = (writer: HLCTimestamp): BatchOperation[] => [
        { type: "putLabels", labels: [label(PHOTO, "by", writer.nodeId, writer)] },
        { type: "putLabels", labels: [label(TRASHED, "by", writer.nodeId, writer)] },
      ];
      const results = await Promise.all([
        adapter.batch(by(at("phone", 1_000))),
        adapter.batch(by(at("tablet", 1_000))),
      ]);
      check(
        results.every((r) => r.stored && r.labels.length === 2),
        "both batches are stored",
      );
      const labels = (await allLabels(adapter)).filter((l) => l.key === "by");
      check(labels.length === 4, `expected four labels, got ${labels.length}`);
    },
  },
];
