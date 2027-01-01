/**
 * What Drive says about where a file lives.
 *
 * **"Synced" is a promise:** a member may delete another copy because of it. It
 * appears only after the cloud confirmed that it holds the file itself. A
 * file's entry reaches the cloud before the file, so the entry alone proves
 * nothing, and every doubt reads as another state.
 */

import { COMMON_DATA_KEY_PREFIX } from "@starkeep/protocol-primitives";
import type { CloudRecord, DriveRecord } from "./drive-client";
import type { SyncStatus } from "./file-link";

/** What the cloud said about one record, or why it said nothing. */
export type CloudAnswer =
  /** The cloud answered. `record` is null when it does not know the record. */
  | { kind: "answered"; record: CloudRecord | null }
  /** A cloud is set up and gave no answer: offline, signed out, or failing. */
  | { kind: "no-answer" }
  /** This computer has no cloud, or its account has no common data there. */
  | { kind: "no-cloud" };

export function syncStatus(local: DriveRecord | null, cloud: CloudAnswer): SyncStatus {
  // "Local only" promises a copy on this computer, so every path to it checks for one.
  const holdsFile = local?.availability?.state === "instant";
  // A file that left this computer may be in a cloud that the account no longer reaches.
  if (cloud.kind === "no-cloud") return holdsFile ? "local-only" : "unknown";
  if (cloud.kind === "no-answer") return "unknown";

  const state = cloud.record?.availability?.state;
  if (!cloud.record || state === "awaiting-upload" || state === "absent") {
    return holdsFile ? "local-only" : "not-in-cloud-yet";
  }
  if (!confirmed(cloud.record)) return "unknown";
  if (!local) return "cloud-only";
  // The local copy has advanced past what the cloud has seen. The other
  // direction is a pull this computer has not run, which leaves nothing to send.
  return local.version > cloud.record.version ? "modified-locally" : "synced";
}

/**
 * Whether the cloud's answer proves that it holds the file.
 *
 * The cloud checks only files under the common-data prefix. A cloud old enough
 * to answer without any check still stores its files under the prefix before
 * that one, so the key tells such an answer apart. An archived original needs
 * no check: the cloud learned of the archiving from its storage.
 */
function confirmed(record: CloudRecord): boolean {
  const availability = record.availability;
  if (!availability || availability.unchecked) return false;
  if (availability.state !== "instant") return true;
  return record.object_storage_key?.startsWith(COMMON_DATA_KEY_PREFIX) ?? false;
}
