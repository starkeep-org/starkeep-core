/**
 * Deleting a record, with the cascade and the one refusal stand-ins add.
 *
 * A listing shows one item per original, so deleting that item deletes the
 * original and everything derived from it: its stand-ins and its derived
 * records (poster frames, skims). Nothing else would ever reach them — no
 * listing shows them — so leaving them would leak storage invisibly.
 *
 * ## And the way back
 *
 * Nothing is destroyed at delete time any more, so a delete is reversible for as
 * long as the retention window lasts. {@link planRecordRestore} and
 * {@link applyRecordRestore} are the mirror image of the pair above, down to the
 * cascade order, and they are what the Trash's restore action is made of.
 *
 * The refusal: a canonical stand-in cannot be deleted on its own while its
 * original is live. The design's hard rule is narrower — the cloud must never
 * lose the canonical stand-in of an *archived* original — but a node cannot
 * see whether the cloud has archived an original, and a node that allowed the
 * delete would ship a tombstone the cloud then has to refuse. One rule on both
 * servers keeps the two answers the same.
 */

import {
  compareHLC,
  generateId,
  hasMetadataTable,
  typeCategory,
  type DataRecord,
  type HLCClock,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  GUARDED_WRITE_ATTEMPTS,
  type BatchOperation,
  type DatabaseAdapter,
} from "@starkeep/storage-adapter";
import { inParts, storeOwnChange } from "@starkeep/sync-engine";
import { readHeldLabels, type HeldLabels } from "../common-records/label-changes.js";

/** Upper bound on one original's children; far above any real original. */
const MAX_CHILDREN = 1_000;

export type DeletePlan =
  | { readonly ok: true; readonly record: DataRecord; readonly cascade: readonly DataRecord[] }
  | { readonly ok: false; readonly status: number; readonly body: Record<string, unknown> };

export async function planRecordDelete(
  db: DatabaseAdapter,
  record: DataRecord,
): Promise<DeletePlan> {
  if (record.standInRole === "canonical" && record.parentId) {
    const original = await db.get(record.parentId);
    if (original && !original.deletedAt) {
      return {
        ok: false,
        status: 409,
        body: {
          error: "CanonicalStandIn",
          detail:
            "the canonical stand-in is what the person sees once the original is archived; " +
            "delete the original to delete both",
        },
      };
    }
  }
  const children = await db.query({
    filters: [
      { field: "parentId", operator: "eq", value: record.id },
      { field: "deletedAt", operator: "isNull" },
    ],
    limit: MAX_CHILDREN,
  });
  return { ok: true, record, cascade: children.records };
}

/** A record's deletion or restore at one time. */
interface OwnChange {
  /** The record as the change leaves it. */
  readonly record: DataRecord;
  /** The writes of the record and its metadata. */
  readonly rows: readonly BatchOperation[];
  /** The write of the labels that the change takes. */
  readonly labels: readonly BatchOperation[];
  /** The same labels and their new state, for a change that lands in parts. */
  readonly takes: (label: RecordLabel) => boolean;
  readonly deletedAt: HLCTimestamp | null;
}

/**
 * Store a record's deletion or restore whole, with its metadata and labels.
 *
 * Another device reads all rows of one time at once, so it would keep a record
 * that arrived without its labels that way for good, and so would every device
 * after a stop in between.
 *
 * Aurora DSQL takes no transaction for a record with more than about 3,000
 * labels. There the labels go first, in parts, and the record last. Until then
 * no device is sent any part, and a repeated request finds the record unchanged
 * and finishes it, with the labels that the stopped one left behind. The last
 * part names the labels again, for one that arrived meanwhile and that the change
 * takes as well.
 *
 * The parts have a writer id of their own. A server goes on after a request that
 * failed, and its next write would raise its own mark past the stored parts.
 *
 * Answers the record as stored, or null when another request changed it since
 * the caller read it.
 */
async function storeWithLabels(
  db: DatabaseAdapter,
  record: DataRecord,
  hlc: HLCTimestamp,
  held: HeldLabels,
  change: (hlc: HLCTimestamp) => OwnChange,
): Promise<DataRecord | null> {
  const own = held.labels.filter((l) => l.recordId === record.id);
  const putLabels = (labels: RecordLabel[], deletedAt: HLCTimestamp | null, at: HLCTimestamp) =>
    ({
      type: "putLabels",
      labels: labels.map((l) => ({ ...l, deletedAt, updatedAt: at })),
    }) as const;
  const whole = change(hlc);
  let stored = whole.record;
  const unfinished = own.filter((l) => held.unfinished.has(l));
  const done = await storeOwnChange(
    db,
    [
      ...whole.rows,
      ...(unfinished.length > 0 ? [putLabels(unfinished, whole.deletedAt, hlc)] : []),
      ...whole.labels,
    ],
    () => {
      const at = { ...hlc, nodeId: `${hlc.nodeId}-${generateId()}` };
      const { record: next, rows, labels, takes, deletedAt } = change(at);
      stored = next;
      const taken = own.filter((l) => held.unfinished.has(l) || takes(l));
      return {
        at: { records: at, labels: at },
        parts: [
          ...inParts(taken).map((part) => [putLabels(part, deletedAt, at)]),
          [...rows, ...labels],
        ],
      };
    },
  );
  return done ? stored : null;
}

const isDeleted = (record: DataRecord): boolean => record.deletedAt !== null;
const isLive = (record: DataRecord): boolean => record.deletedAt === null;

/**
 * Delete or restore one record, by `change`, unless `isDone` finds it in the
 * wanted state already.
 *
 * Two requests can delete one record at once. The labels carry the time of the
 * first, and a restore finds them by the time on the record, so the second must
 * not move that time. The write is therefore guarded by the row that was read,
 * and starts again from the new row when another request was faster.
 *
 * Parts that this request stored by then are above its mark, and may cover parts
 * of the faster one. They take the state of the record in one more change, which
 * leaves the record as it is.
 *
 * Answers the record as `change` made it, or as the other request left it.
 */
async function changeWhole(
  db: DatabaseAdapter,
  planned: DataRecord,
  plannedLabels: HeldLabels,
  clock: HLCClock,
  isDone: (record: DataRecord) => boolean,
  change: (record: DataRecord, hlc: HLCTimestamp) => OwnChange,
): Promise<DataRecord> {
  let record = planned;
  let held = plannedLabels;
  for (let attempt = 1; attempt <= GUARDED_WRITE_ATTEMPTS; attempt += 1) {
    const done = isDone(record);
    if (done && held.unfinished.size === 0) return record;
    // The rows may come from a device whose clock runs ahead of this one, and a
    // change below their last one would lose against it in sync.
    const { id } = record;
    clock.receive(
      held.labels.reduce(
        (last, l) => (l.recordId === id && compareHLC(l.updatedAt, last) > 0 ? l.updatedAt : last),
        record.updatedAt,
      ),
    );
    const from = record;
    const leftovers: OwnChange = {
      record: from,
      rows: [{ type: "putSnapshot", record: from, replaces: from.updatedAt }],
      labels: [],
      takes: () => false,
      deletedAt: from.deletedAt,
    };
    const stored = await storeWithLabels(db, from, clock.now(), held, (hlc) =>
      done ? leftovers : change(from, hlc),
    );
    if (stored) return stored;
    record = (await db.get(record.id)) ?? record;
    held = await readHeldLabels(db, [record.id]);
  }
  throw new Error(`record ${planned.id} kept changing during ${GUARDED_WRITE_ATTEMPTS} writes`);
}

/**
 * Tombstone the record and its cascade, each with its metadata and labels.
 *
 * Each row takes its own clock reading rather than sharing one, so the rows
 * keep distinct positions in the per-node order the sync scan walks.
 * Tombstones rather than removals, so the cascade itself syncs.
 */
export async function applyRecordDelete(
  db: DatabaseAdapter,
  plan: Extract<DeletePlan, { ok: true }>,
  clock: HLCClock,
): Promise<DataRecord[]> {
  const deleted: DataRecord[] = [];
  const records = [...plan.cascade, plan.record];
  const held = await readHeldLabels(
    db,
    records.map((r) => r.id),
  );
  // Children first: a peer applying rows in clock order then never holds a
  // live stand-in whose original is already gone.
  for (const planned of records) {
    deleted.push(
      await changeWhole(db, planned, held, clock, isDeleted, (record, hlc) => {
        const recordId = record.id as StarkeepId;
        const typeId = typeCategory(record.type);
        const tombstone: DataRecord = { ...record, updatedAt: hlc, deletedAt: hlc };
        return {
          record: { ...tombstone, version: record.version + 1 },
          rows: [
            { type: "putSnapshot", record: tombstone, replaces: record.updatedAt },
            // Tombstoned, not destroyed, so that a restore is complete: dimensions and a
            // ThumbHash are reported by an app over the bytes, and the platform cannot
            // re-derive either. The reaper performs the hard delete at the end of the
            // retention window, with everything else.
            ...(hasMetadataTable(typeId)
              ? [{ type: "tombstoneMetadata", typeId, recordId, hlc } as const]
              : []),
          ],
          labels: [{ type: "tombstoneLabels", recordId, hlc }],
          takes: (label) => label.deletedAt === null,
          deletedAt: hlc,
        };
      }),
    );
  }
  return deleted;
}

export type RestorePlan =
  | { readonly ok: true; readonly record: DataRecord; readonly cascade: readonly DataRecord[] }
  | { readonly ok: false; readonly status: number; readonly body: Record<string, unknown> };

/**
 * Plan a restore: the tombstoned record, and the tombstoned children to bring back
 * with it.
 *
 * The mirror of {@link planRecordDelete}, over the other side of the tombstone,
 * with one asymmetry that is not a choice. The delete takes its own clock reading
 * per row, deliberately, so the rows keep distinct positions in the per-node order
 * the sync scan walks — which means there is no shared stamp a restore could select
 * on. So the cascade is every tombstoned child, and the one kind that must not come
 * back is refused by {@link applyRecordRestore} as it writes, where the question
 * can be answered: two stand-ins that both lost their original are both tombstoned
 * at plan time, so the slot looks free to either until the first one lands.
 *
 * Refuses a record that is not deleted, which is not a no-op worth being quiet
 * about: a Trash view offering restore on a live record is a view reading a stale
 * page, and the person should be told rather than shown a success.
 *
 * Refuses a stand-in whose slot a live sibling already holds, for the same
 * reason. The cascade's losers are answered as the restore writes, but the record
 * itself is written first, so for it the plan-time answer is the write-time one.
 */
export async function planRecordRestore(
  db: DatabaseAdapter,
  record: DataRecord,
): Promise<RestorePlan> {
  if (!record.deletedAt) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "NotDeleted",
        detail: "this record is not deleted, so there is nothing to restore",
      },
    };
  }
  if (record.standInRole !== null && (await slotTaken(db, record))) {
    return { ok: false, status: 409, body: RESTORE_SLOT_TAKEN };
  }
  const children = await db.query({
    filters: [
      { field: "parentId", operator: "eq", value: record.id },
      { field: "deletedAt", operator: "isNotNull" },
    ],
    limit: MAX_CHILDREN,
  });
  return { ok: true, record, cascade: [...children.records] };
}

/**
 * The refusal for a stand-in whose slot a live sibling holds. Shared by the
 * planner and by the callers of {@link applyRecordRestore}, which can still meet
 * it when a sibling lands between the plan and the write.
 */
export const RESTORE_SLOT_TAKEN: Readonly<Record<string, unknown>> = {
  error: "SlotTaken",
  detail: "another stand-in already holds this record's slot, so it stays deleted",
};

/** Whether a live sibling already holds the stand-in slot this child would take. */
async function slotTaken(db: DatabaseAdapter, child: DataRecord): Promise<boolean> {
  const occupant = await db.query({
    filters: [
      { field: "parentId", operator: "eq", value: child.parentId },
      { field: "standInRole", operator: "eq", value: child.standInRole },
      // A `smaller` slot is per fidelity; `canonical` is the one slot per original.
      ...(child.standInRole === "smaller" && child.fidelity !== null
        ? [{ field: "fidelity", operator: "eq" as const, value: child.fidelity }]
        : []),
      { field: "deletedAt", operator: "isNull" },
    ],
    limit: 1,
  });
  return occupant.records.length > 0;
}

/**
 * Lift the record's tombstone and its cascade's, each with metadata and labels.
 *
 * The mirror image of {@link applyRecordDelete}, with the order reversed: the
 * original first and the children after, so no peer applying rows in clock order
 * ever holds a live stand-in whose original is still tombstoned. The delete went
 * children-first for the same reason read the other way round.
 *
 * Each row takes its own clock reading, later than its deletion, and stores it
 * as `liveSince` too. Sync compares that time with every deletion it meets, so
 * the restoration reaches every place the deletion reached. `version` advances,
 * because a restore is a revision of the record.
 *
 * **A stand-in whose slot is already taken when its turn comes stays deleted.** A
 * stand-in that lost its slot to another was tombstoned on purpose, and restoring
 * both would put two in one slot, which the uniqueness index on either SQL backend
 * refuses outright — so a restore that tried would fail rather than quietly do the
 * wrong thing. The question can only be answered here: at plan time both losers and
 * winners are tombstoned, so the slot looks free to either.
 *
 * Answers an empty array when the record itself lost its slot between the plan
 * and the write; a caller reports that as {@link RESTORE_SLOT_TAKEN}.
 *
 * Bytes are not this function's business. A restore inside the retention window
 * is pure row work, because the reaper has not touched them; past it, the bytes
 * are gone and an app re-reports what it can.
 */
export async function applyRecordRestore(
  db: DatabaseAdapter,
  plan: Extract<RestorePlan, { ok: true }>,
  clock: HLCClock,
): Promise<DataRecord[]> {
  const restored: DataRecord[] = [];
  const records = [plan.record, ...plan.cascade];
  const held = await readHeldLabels(
    db,
    records.map((r) => r.id),
  );
  for (const planned of records) {
    if (!planned.deletedAt) continue;
    if (planned.standInRole !== null && (await slotTaken(db, planned))) {
      // The record itself lost its slot after the plan: nothing comes back, since
      // its cascade belongs to a record that stays deleted.
      if (planned === plan.record) return [];
      continue;
    }
    restored.push(
      await changeWhole(db, planned, held, clock, isLive, (record, hlc) => {
        const deletedAt = record.deletedAt!;
        const recordId = record.id as StarkeepId;
        const typeId = typeCategory(record.type);
        const live: DataRecord = {
          ...record,
          deletedAt: null,
          liveSince: hlc,
          updatedAt: hlc,
          version: record.version + 1,
        };
        return {
          record: live,
          rows: [
            // A full-row write rather than an "undelete": it recomputes the stand-in
            // slot, which the deletion cleared, so a restored canonical stand-in takes
            // its slot back instead of coming home without one.
            { type: "putSnapshot", record: live, replaces: record.updatedAt },
            ...(hasMetadataTable(typeId)
              ? [{ type: "restoreMetadata", typeId, recordId } as const]
              : []),
          ],
          labels: [{ type: "restoreLabels", recordId, deletedAt, hlc }],
          takes: (label) =>
            label.deletedAt !== null && compareHLC(label.deletedAt, deletedAt) === 0,
          deletedAt: null,
        };
      }),
    );
  }
  return restored;
}

/** What the keep rule reads of a record in the incoming exchange. */
type ExchangedRecord = Pick<DataRecord, "id" | "deletedAt">;

/**
 * Whether the cloud must refuse a synced tombstone of `current`.
 *
 * The canonical stand-in of an archived original is all a person can see of
 * the photograph until a restore, so the cloud keeps it: the sync transport
 * stores the live row instead and ships it back to the node that deleted it.
 * One tombstone passes: one that arrives with its original's own tombstone in
 * the same exchange, which is a delete of the whole item.
 *
 * `exchange` is the incoming request, read for the original's tombstone.
 */
export async function keepCanonicalOfArchivedOriginal(
  db: DatabaseAdapter,
  current: DataRecord,
  exchange: { records?: ReadonlyArray<ExchangedRecord> },
): Promise<boolean> {
  if (current.standInRole !== "canonical" || !current.parentId) return false;
  const parentId = current.parentId;
  const incoming = exchange.records ?? [];
  if (incoming.some((r) => r.id === parentId && r.deletedAt)) return false;
  const original = await db.get(parentId);
  if (!original || original.deletedAt || !original.objectStorageKey) return false;
  const row = (await db.getAvailability([original.objectStorageKey])).get(
    original.objectStorageKey,
  );
  return row?.state === "archived" || row?.state === "restoring";
}
