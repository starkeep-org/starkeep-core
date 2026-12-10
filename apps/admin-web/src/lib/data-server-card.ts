/**
 * The Data Server card's badge and message, from what admin-web can read:
 * whether the server answers its health, the state its start left in
 * `STARKEEP_DIR`, and the side its sync waits on (STA-295).
 */

/**
 * The state the data server's start leaves in `STARKEEP_DIR`, as the daemon
 * status route returns it (`@starkeep/operator/data-server-state`, which the
 * browser bundle may not import).
 */
export type DataServerState =
  | { state: "upgrading"; migration: string }
  | { state: "failed"; message: string }
  | { state: "ready"; lines: string[] };

export type SyncUpdateRequired = "cloud" | "device" | null;

export interface DataServerReading {
  /** Whether the server answers its health; null before the first probe. */
  online: boolean | null;
  /** Whether the server's process runs, while it does not answer yet. */
  running?: boolean;
  /** The state its start left, while it does not answer. */
  state?: DataServerState | null;
  /** From the health answer: the side that must update before sync resumes. */
  updateRequired?: SyncUpdateRequired;
}

export type DataServerBadge = "Running" | "Offline" | "Upgrading" | "Update required";

export interface DataServerCard {
  /** Null while the first probe runs. */
  badge: DataServerBadge | null;
  /** A sentence under the badge, or null for the card's usual description. */
  message: string | null;
}

export const CLOUD_NEEDS_UPDATE = "The cloud needs an update.";
export const DEVICE_NEEDS_UPDATE =
  "This computer needs an update. Run `starkeep update --platform`.";

export function dataServerCard(reading: DataServerReading): DataServerCard {
  if (reading.online === null) return { badge: null, message: null };
  if (reading.online) {
    if (reading.updateRequired === "cloud") {
      return { badge: "Update required", message: CLOUD_NEEDS_UPDATE };
    }
    if (reading.updateRequired === "device") {
      return { badge: "Update required", message: DEVICE_NEEDS_UPDATE };
    }
    return { badge: "Running", message: null };
  }
  // An upgrade runs before the server listens, for as long as it takes
  // (MIGRATE-011). A file left by a process that died says nothing more:
  // the next start finishes the upgrade.
  if (reading.state?.state === "upgrading" && reading.running) {
    return { badge: "Upgrading", message: null };
  }
  if (reading.state?.state === "failed") {
    return { badge: "Offline", message: reading.state.message };
  }
  return { badge: "Offline", message: null };
}
