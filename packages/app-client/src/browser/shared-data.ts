/**
 * `@starkeep/app-client/browser/shared-data`: the functions for shared entries in
 * an app's page. They work on the browser's copy, which the caller names as
 * `copy`. A call that the copy has no answer for reports `cloudRequired`.
 */
export {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listSharedEntries,
  putSharedEntry,
  signedInPerson,
  type Person,
  type SharedDataCaller,
  type SharedDataRefusal,
  type SharedDataResult,
  type SharedEntry,
} from "../shared-data";
export { listEntriesOfAllGroups, listGroups, type AppGroup, type GroupEntry } from "../groups";
