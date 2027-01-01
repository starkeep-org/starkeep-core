/**
 * `@starkeep/app-client/browser/shared-data`: the functions for the entries that
 * the users of an app keep together, in the app's page. Each call names the client
 * of `openOfflineData` as `copy`, and the browser's copy answers it, also without
 * a connection. A call that the copy cannot answer goes to the app's data proxy.
 */
export {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  putSharedEntry,
  removeRefusedChange,
  type CopyCaller,
  type Person,
  type RefusedChange,
  type SharedDataRefusal,
  type SharedDataResult,
  type SharedEntry,
  type SharedEntryPage,
  type SharedEntryQuery,
} from "../shared-data";
