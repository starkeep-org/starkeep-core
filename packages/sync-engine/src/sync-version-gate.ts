/**
 * The sync version gate (STA-295, plan D13, R21).
 *
 * A node asks the gate before each sync round. The gate compares this
 * device's sync version with the one the cloud's `/health` reports, and
 * holds the rounds while they differ. A 426 from either transport closes the
 * gate the same way. While closed, the gate asks `/health` again once a
 * minute, and opens without a restart once the versions match. Changes made
 * meanwhile stay in the node's tables and upload queue, so a closed gate
 * loses nothing (SYNC-076).
 *
 * A health answer that is not 200, or not JSON, says nothing about versions:
 * a cloud that is upgrading answers 503 and must not read as a mismatch
 * (SYNC-086). A health answer without `syncProtocolVersion` comes from a
 * cloud from before sync versions, which counts as version 1 (F44).
 *
 * Until the first answer, the gate holds every round and reports the failed
 * check as the error. A cloud from before sync versions refuses no request,
 * and a round against it would store file keys of another layout for good.
 */
import { SYNC_PROTOCOL_VERSION, readSyncVersion } from "@starkeep/protocol-primitives";
import { SyncError, SyncVersionMismatchError, type SyncVersionUpdate } from "./errors.js";

export type SyncVersionGateState =
  | { readonly open: true }
  | {
      readonly open: false;
      readonly update: SyncVersionUpdate;
      readonly deviceVersion: number;
      readonly cloudVersion: number;
      readonly message: string;
    };

export interface SyncVersionGate {
  /**
   * Whether a round may run now. Asks `/health` when the last answer is older
   * than the poll interval, or while the cloud has never answered, and
   * otherwise answers from the last state. Callers during a check share it and
   * wait for its answer. Rejects with a {@link SyncError} when the check fails
   * and the cloud has never answered: the node shows it as the sync error and
   * runs no round.
   */
  allows(): Promise<boolean>;
  /**
   * Ask `/health` now, whatever the poll interval, and answer as `allows`.
   * For a person's "Sync now", which should not wait out the interval.
   */
  refresh(): Promise<boolean>;
  /** Close the gate after a transport's 426. */
  block(error: SyncVersionMismatchError): void;
  /** The gate's state, for the node's status. */
  state(): SyncVersionGateState;
}

export interface SyncVersionGateOptions {
  /** The cloud's health URL, such as `<cloud>/apps/<app>/health`. */
  readonly healthUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  /** This device's sync version. Defaults to `SYNC_PROTOCOL_VERSION`. */
  readonly version?: number;
  /** How often the gate asks `/health`. Defaults to 60 seconds. */
  readonly pollMs?: number;
  /**
   * How long one check waits for `/health`. Defaults to 10 seconds. A cloud
   * that does not answer by then counts as a failed check.
   */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** Called whenever the gate opens or closes. */
  readonly onChange?: (state: SyncVersionGateState) => void;
}

const OPEN: SyncVersionGateState = { open: true };

export function createSyncVersionGate(options: SyncVersionGateOptions): SyncVersionGate {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const version = options.version ?? SYNC_PROTOCOL_VERSION;
  const pollMs = options.pollMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  let current: SyncVersionGateState = OPEN;
  /** When the last check or refusal ended, or null while the cloud has never answered. */
  let checkedAt: number | null = null;
  let checking: Promise<boolean> | null = null;

  function set(next: SyncVersionGateState): void {
    const changed =
      next.open !== current.open ||
      (!next.open && !current.open && next.cloudVersion !== current.cloudVersion);
    current = next;
    if (changed) options.onChange?.(next);
  }

  function closedFor(error: SyncVersionMismatchError): SyncVersionGateState {
    return {
      open: false,
      update: error.update,
      deviceVersion: error.deviceVersion,
      cloudVersion: error.cloudVersion,
      message: error.message,
    };
  }

  async function cloudVersion(): Promise<number> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(options.healthUrl, { signal: controller.signal });
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { syncProtocolVersion?: unknown };
      const raw = body?.syncProtocolVersion;
      return readSyncVersion(typeof raw === "number" || typeof raw === "string" ? raw : undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  async function ask(): Promise<boolean> {
    try {
      const cloud = await cloudVersion();
      set(cloud === version ? OPEN : closedFor(new SyncVersionMismatchError(version, cloud)));
    } catch (err) {
      if (checkedAt === null) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new SyncError(`The cloud did not answer its health check: ${reason}.`, err);
      }
    }
    checkedAt = now();
    return current.open;
  }

  // One check at a time, and no answer from the state it may change: a cloud
  // from before sync versions refuses no request, so a round that ran beside
  // the first check would reach it.
  function check(): Promise<boolean> {
    checking ??= ask().finally(() => {
      checking = null;
    });
    return checking;
  }

  return {
    async allows() {
      if (checking || checkedAt === null || now() - checkedAt >= pollMs) return check();
      return current.open;
    },
    refresh: check,
    block(error) {
      checkedAt = now();
      set(closedFor(error));
    },
    state() {
      return current;
    },
  };
}
