import type { DataRecord, HLCClock, HLCTimestamp, StarkeepId } from "@starkeep/protocol-primitives";
import type { DatabaseAdapter, ObjectStorageAdapter } from "@starkeep/storage-adapter";
import type {
  AppSyncableApplier,
  AppSyncableNamespaceStore,
  AppSyncableRowEntry,
  ExchangeResult,
  ScanCapableApplier,
  SyncEngine,
  SyncStateStore,
  Watermarks,
} from "../../src/types.js";
import type { RecordResidency } from "../../src/residency.js";
import type { TableSpec } from "./mock-app-source.js";

export type DT = "SR" | "AR" | "AW";

export type Presence = "neither" | "local-only" | "cloud-only" | "both-same" | "both-diverged";

export type TombState = "nd" | "cd" | "ld" | "bd" | "bd-diff-ts" | "cdu";

export type BlobState = "nb" | "cb" | "lb" | "bb" | "nh";

export type WmState = "0" | "p" | "cur" | "cR" | "lR";

export type BatchShape =
  | "single"
  | "multi-homogeneous"
  | "multi-mixed-nodes"
  | "exceeds-page-limit";

export interface CaseSpec {
  readonly dt: DT;
  readonly presence: Presence;
  readonly tomb?: TombState;
  readonly blob?: BlobState;
  readonly wm?: WmState;
  readonly batch?: BatchShape;
  readonly batchCount?: number;
  readonly maxItems?: number;
  readonly appId?: string;
  readonly nodeIds?: { local: string; cloud: string };
}

export type Verb = "insert" | "update" | "soft-delete";

export interface Operation {
  readonly side: "local" | "cloud";
  readonly verb: Verb;
  readonly withBlob?: boolean;
  readonly target?: StarkeepId;
  readonly newContent?: Uint8Array;
}

export type BlobTarget =
  | "all"
  | "first"
  | "middle"
  | "last"
  | { index: number }
  | { id: StarkeepId };

export type FailureSpec =
  | {
      kind: "blob-upload-fails";
      target?: BlobTarget;
      recov: "transient" | "persistent";
    }
  | {
      kind: "blob-download-fails";
      target?: BlobTarget;
      recov: "transient" | "persistent";
    }
  | { kind: "fail-before-request"; recov: "transient" | "persistent" }
  | {
      kind: "fail-after-send-before-response";
      recov: "transient" | "persistent";
    }
  | { kind: "partial-response-truncated"; at?: number };

export interface ExchangeOpts {
  readonly rounds: number | "until-converged";
  readonly inject?: FailureSpec;
}

export interface Side {
  readonly role: "local" | "cloud";
  readonly nodeId: string;
  readonly db: DatabaseAdapter;
  readonly storage: ObjectStorageAdapter;
  readonly applier: AppSyncableApplier & ScanCapableApplier;
  readonly namespaces: AppSyncableNamespaceStore;
  readonly clock: HLCClock;
  /**
   * Direct access to the in-memory app-row store, for assertions.
   *
   * Stored rows (column maps), not wire entries — the mock models a table now,
   * so a tombstoned row is a row with `deleted_at` set, exactly as in SQL.
   */
  readonly appRows: Map<string, Record<string, unknown>>;
  /** Adds a table to the app on this side, as a newer version of the app does. */
  readonly declareTable: (table: TableSpec) => void;
}

export interface World {
  readonly spec: ResolvedSpec;
  readonly local: Side;
  readonly cloud: Side;
  readonly engine: SyncEngine;
  readonly syncState: SyncStateStore;

  readonly subjectId: StarkeepId;
  readonly subjectIds: readonly StarkeepId[];

  objectKey(id?: StarkeepId): string;
  hlcOf(id: StarkeepId): HLCTimestamp;

  // Populated for both-diverged
  readonly localHlc?: HLCTimestamp;
  readonly cloudHlc?: HLCTimestamp;
  readonly expectedWinnerHlc?: HLCTimestamp;

  driveOperation(op: Operation): Promise<void>;
  exchange(opts: ExchangeOpts): Promise<ExchangeResult[]>;

  /**
   * Model a cloud redeploy: hard-delete every cloud-side record, app row and
   * blob while leaving the local side — including its `peerWatermarks`, which
   * still claim the cloud holds everything — untouched. This seeds the
   * inconsistent state a consistent sync history can't produce (the
   * `cloud-lost-after-sync` scenario): recovery must come from the responder
   * reporting its true coverage, not from local bookkeeping.
   */
  wipeCloud(): Promise<void>;

  recordExists(side: "local" | "cloud", id?: StarkeepId): Promise<boolean>;
  blobExists(side: "local" | "cloud", key?: string): Promise<boolean>;
  getRecord(side: "local" | "cloud", id?: StarkeepId): Promise<DataRecord | null>;
  getAppRow(side: "local" | "cloud", id?: StarkeepId): Promise<AppSyncableRowEntry | null>;
  residency(side: "local" | "cloud", id?: StarkeepId): Promise<RecordResidency>;
  /**
   * The rows watermarks (`own`, `peer`) and the bytes watermarks beside them.
   * A bytes watermark is null until first written.
   */
  watermarks(): Promise<{
    own: Watermarks;
    peer: Watermarks;
    ownBytes: Watermarks | null;
    peerBytes: Watermarks | null;
  }>;
}

/** Spec with all defaults resolved. */
export interface ResolvedSpec {
  readonly dt: DT;
  readonly presence: Presence;
  readonly tomb: TombState;
  readonly blob: BlobState;
  readonly wm: WmState;
  readonly batch: BatchShape;
  readonly batchCount: number;
  readonly maxItems: number;
  readonly appId: string;
  readonly nodeIds: { local: string; cloud: string };
}
