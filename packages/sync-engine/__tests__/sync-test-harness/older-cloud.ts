/** A cloud that keeps the version that won over a pushed row to itself. */
import type { SyncExchangeRequest } from "../../src/types.js";

/**
 * `request` as an earlier version of the cloud reads it, without the field that
 * asks for the versions that won. An earlier version of a device sends the same.
 * The device then offers its older version again in every sync.
 */
export function toOlderCloud(request: SyncExchangeRequest): SyncExchangeRequest {
  const { takesWinningVersions: _, ...known } = request;
  return known;
}
