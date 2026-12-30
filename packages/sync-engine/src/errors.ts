import {
  SYNC_VERSION_HEADER,
  StarkeepError,
  readSyncVersion,
  syncVersionMismatchMessage,
} from "@starkeep/protocol-primitives";

export class SyncError extends StarkeepError {
  constructor(message: string, cause?: unknown) {
    super(message, "SYNC_ERROR", cause);
    this.name = "SyncError";
  }
}

/**
 * The cloud itself answered an exchange with an error: its rules forbid a row
 * of the push, its database cannot store one, or its code failed. An answer 413
 * counts too, because the push is too large for the cloud's function. Never
 * thrown for a busy cloud (429, 503) or for another answer of a gateway in front
 * of it, because neither says anything about the push.
 */
export class SyncRefusedError extends SyncError {
  constructor(
    message: string,
    /** The code that the cloud's answer names, or null. */
    readonly cloudCode: string | null = null,
  ) {
    super(message);
    this.name = "SyncRefusedError";
  }
}

/**
 * The header that carries this device's sync version, or none at version 1.
 * A missing header counts as version 1 (F44), so the two say the same, and
 * leaving it out keeps a browser's requests inside the CORS headers that
 * clouds from before sync versions allow.
 */
export function syncVersionHeader(version: number): Record<string, string> {
  return version === 1 ? {} : { [SYNC_VERSION_HEADER]: String(version) };
}

/** Which side of a sync must update when the sync versions differ. */
export type SyncVersionUpdate = "cloud" | "device";

/**
 * The cloud refused a request with 426 because this device's sync version
 * differs from the cloud's (STA-295, SYNC-082). The node stops its rounds
 * until the versions match (SYNC-075, SYNC-077); its changes stay queued.
 */
export class SyncVersionMismatchError extends SyncError {
  readonly update: SyncVersionUpdate;

  constructor(
    readonly deviceVersion: number,
    readonly cloudVersion: number,
  ) {
    super(syncVersionMismatchMessage(deviceVersion, cloudVersion));
    this.name = "SyncVersionMismatchError";
    this.update = deviceVersion > cloudVersion ? "cloud" : "device";
  }
}

/**
 * The cloud's 426 answer as a {@link SyncVersionMismatchError}. The cloud
 * names its version in the response's header and its body. A 426 that names
 * no version, or this device's own, can only come from a cloud newer than
 * this device, so the error names this device as the side to update.
 */
export async function syncVersionErrorFrom(
  response: Response,
  deviceVersion: number,
): Promise<SyncVersionMismatchError> {
  let fromBody: unknown;
  try {
    fromBody = ((await response.clone().json()) as { syncProtocolVersion?: unknown })
      .syncProtocolVersion;
  } catch {
    fromBody = undefined;
  }
  const raw = response.headers.get(SYNC_VERSION_HEADER) ?? fromBody;
  const named =
    typeof raw === "number" || typeof raw === "string" ? readSyncVersion(raw) : deviceVersion;
  return new SyncVersionMismatchError(
    deviceVersion,
    named === deviceVersion ? deviceVersion + 1 : named,
  );
}
