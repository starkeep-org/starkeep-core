/**
 * `@starkeep/app-client/browser`: what an app's page itself uses. That is the
 * offline copy of its data (STA-95, see `client.ts`) and the ID of a new group.
 *
 * The page entry exports the copy's client alone. The copy itself, the node and the
 * request handler, runs in the worker (`@starkeep/app-client/browser/worker`),
 * so the page's bundle carries no sync engine, SQLite driver or Kysely.
 */
export {
  openOfflineData,
  type OfflineData,
  type OfflineStatus,
  type OpenOfflineDataOptions,
  type SignOutAnswer,
} from "./client.js";
export type { OfflineAnswer, OfflineRequest } from "./handler.js";
export type { OfflineManifest } from "./manifest.js";
export { isGroupId, newGroupId } from "../group-id.js";
export { registerShellWorker, type RegisterShellWorkerOptions } from "./shell.js";
export type { SyncOutcome } from "./worker.js";
