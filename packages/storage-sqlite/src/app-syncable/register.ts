import { sharedTableInfo } from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { upsertAppSyncableNamespace } from "./namespace.js";
import { createSharedCopyTables } from "./shared-copy.js";
import {
  appSyncableNamespaceTables,
  createAppSyncableTables,
  createReservedFileRecordsTable,
  type AppSyncableDeclaration,
} from "./tables.js";

/**
 * Create an app's syncable tables and register its namespace, from its
 * manifest's `appSpecificSyncable` block. Idempotent, so a node may run it on
 * every start.
 *
 * The desktop's local installer runs the same two halves as separate ledger
 * steps; a node that holds an app's private data without installing the app,
 * as Photos Mobile does, calls this once at bring-up. Both therefore create
 * identical tables.
 */
export function registerAppSyncableNamespace(
  db: RawDatabase,
  appId: string,
  syncable: AppSyncableDeclaration,
): void {
  createAppSyncableTables(db, appId, syncable.tables);
  if (syncable.files) createReservedFileRecordsTable(db, appId);
  const shared = syncable.shared ?? [];
  createSharedCopyTables(db, appId, shared);
  // One write of both lists. A list without the shared tables in between would
  // let every shared entry load again at each start.
  upsertAppSyncableNamespace(
    db,
    appId,
    appSyncableNamespaceTables(db, appId, syncable),
    syncable.files === true,
    shared.map(sharedTableInfo),
  );
}
