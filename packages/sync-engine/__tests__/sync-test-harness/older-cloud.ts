/** The answers of a cloud that keeps a newer version without a word. */
import { claimedBy } from "../../src/transports/winning-versions.js";
import type { SyncExchangeRequest, SyncExchangeResponse } from "../../src/types.js";

/**
 * The answer that an earlier version of the cloud gives to `request`: the rows
 * above the positions of the request, without the versions that won over a
 * pushed row. A device then offers the older version again in every sync.
 */
export function answerOfOlderCloud(
  request: SyncExchangeRequest,
  response: SyncExchangeResponse,
): SyncExchangeResponse {
  const claimed = claimedBy(request.watermarks);
  return {
    ...response,
    records: response.records.filter((r) => !claimed(r.updatedAt)),
    labels: (response.labels ?? []).filter((l) => !claimed(l.updatedAt)),
    appSyncableRows: (response.appSyncableRows ?? []).filter((e) => !claimed(e.timestamp)),
  };
}
